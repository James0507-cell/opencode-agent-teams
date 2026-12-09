/**
 * Live eval harness: run the same scenario through a native-subagent arm
 * and an Agent Teams arm in throwaway scratch projects, then score both
 * with simple required-content checks.
 *
 * This is a v1 heuristic harness (see docs/13-improvement-research.md):
 * it measures wall time, exit status, a rough tool-event count, and
 * whether required markers appear in the final output (or a produced
 * file). It is not an LLM rubric judge.
 *
 * Usage:
 *   bun run scripts/eval.ts [--model=provider/model]
 *                           [--arms=team,native]
 *                           [--scenarios=parallel-research,single-lookup]
 *                           [--timeout-ms=420000] [--strict] [--out=path]
 *
 * The model defaults to $AGENT_TEAMS_EVAL_MODEL or
 * "opencode-go/deepseek-v4.1-flash" (the model used for the docs/06 live
 * QA). Each run uses `opencode run --standalone --auto` in a fresh
 * scratch directory under /tmp/opencode when available.
 */
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

type Arm = "team" | "native";

interface Scenario {
  name: string;
  goal: string;
  checks: string[];
  /** File whose contents are also judged, when the run produces it. */
  outputFile?: string;
  armInstructions: Record<Arm, string>;
}

const SEED_FILES: Record<string, string> = {
  "src/auth.ts": [
    "// AUTH_ENTRY_POINT",
    "export function parseToken(token: string): { userID: string } {",
    "  if (!token.startsWith('tok_')) throw new Error('bad token');",
    "  return { userID: token.slice(4) };",
    "}",
    "",
  ].join("\n"),
  "src/session.ts": [
    "// SESSION_ENTRY_POINT",
    "import { parseToken } from './auth';",
    "",
    "export function createSession(token: string) {",
    "  const { userID } = parseToken(token);",
    "  return { userID, sessionID: `ses_${userID}` };",
    "}",
    "",
  ].join("\n"),
  "src/billing.ts": [
    "// BILLING_ENTRY_POINT",
    "export function chargeCard(cardID: string, cents: number): boolean {",
    "  if (cents <= 0) return false;",
    "  return cardID.startsWith('card_');",
    "}",
    "",
  ].join("\n"),
};

const SCENARIOS: Scenario[] = [
  {
    name: "parallel-research",
    goal:
      "Investigate this scratch project, which has src/auth.ts, src/session.ts, and src/billing.ts. Find the main exported function in each file and summarize what it does in 2-3 sentences. Base every claim only on the files.",
    checks: ["parsetoken", "createsession", "chargecard"],
    armInstructions: {
      team:
        "Use Agent Teams: spawn up to 3 teammates (one per file, agent general) with a shared task board, and use team_wait with an until predicate (e.g. all_tasks_completed) before answering. Do not read the files yourself before delegating.",
      native:
        "Use the native subagent tool in parallel, one subagent per file. Do not read the files yourself before delegating. Wait for all reports before answering.",
    },
  },
  {
    name: "dependent-chain",
    goal:
      "In this scratch project, determine how src/session.ts depends on src/auth.ts, then write chain-report.md in the project root explaining the dependency and naming the exported functions involved.",
    checks: ["parsetoken", "createsession", "import"],
    outputFile: "chain-report.md",
    armInstructions: {
      team:
        "Use Agent Teams with at most 2 teammates and a shared task board: one task reads src/auth.ts, and a dependent task reading src/session.ts must be blockedBy the auth task. Use team_wait with until=all_tasks_completed. One teammate (or you, after completion) writes chain-report.md from the findings.",
      native:
        "Use native subagents sequentially: first a subagent reads src/auth.ts and reports its exported function; only after that report, a second subagent reads src/session.ts, explains the dependency, and writes chain-report.md.",
    },
  },
  {
    name: "single-lookup",
    goal:
      "What is the name of the exported function in src/billing.ts? Answer with only that single function name.",
    checks: ["chargecard"],
    armInstructions: {
      team:
        "Answer directly. Do not spawn teammates for this trivial lookup.",
      native: "Answer directly without delegating.",
    },
  },
];

interface RunResult {
  scenario: string;
  arm: Arm;
  model: string;
  durationMs: number;
  exitCode: number | null;
  timedOut: boolean;
  score: number;
  checksPassed: string[];
  checksFailed: string[];
  toolEvents: number;
  scratchDir: string;
}

function parseArgs(argv: string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i]!;
    if (!raw.startsWith("--")) continue;
    const eq = raw.indexOf("=");
    if (eq >= 0) {
      args.set(raw.slice(2, eq), raw.slice(eq + 1));
    } else if (i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) {
      args.set(raw.slice(2), argv[++i]!);
    } else {
      args.set(raw.slice(2), "true");
    }
  }
  return args;
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function countToolEvents(stdout: string): number {
  let count = 0;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as { type?: unknown };
      if (typeof parsed.type === "string" && parsed.type.includes("tool")) {
        count += 1;
      }
    } catch {
      // Not a JSON event line; ignore.
    }
  }
  return count;
}

interface OpencodeRun {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runOpencode(
  cwd: string,
  model: string,
  prompt: string,
  timeoutMs: number,
): Promise<OpencodeRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "opencode",
      ["run", "--standalone", "--auto", "--model", model, prompt],
      { cwd, env: process.env },
    );
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const cap = (chunk: Buffer, current: string) => {
      const next = current + chunk.toString();
      return next.length > 2_000_000 ? next.slice(-2_000_000) : next;
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5_000).unref?.();
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout = cap(chunk, stdout);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = cap(chunk, stderr);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

async function writeScratch(
  scenario: Scenario,
  arm: Arm,
  repoRoot: string,
): Promise<string> {
  let base = "/tmp/opencode";
  try {
    await access(base);
  } catch {
    base = tmpdir();
  }
  const dir = await mkdtemp(path.join(base, `agent-teams-eval-${scenario.name}-${arm}-`));
  await mkdir(path.join(dir, "src"), { recursive: true });
  for (const [relative, content] of Object.entries(SEED_FILES)) {
    await writeFile(path.join(dir, relative), content);
  }
  const config: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
    ...(arm === "team" ? { plugins: [repoRoot] } : {}),
  };
  await writeFile(path.join(dir, "opencode.json"), JSON.stringify(config, null, 2));
  return dir;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const model =
    args.get("model") ??
    process.env.AGENT_TEAMS_EVAL_MODEL ??
    "opencode-go/deepseek-v4.1-flash";
  const timeoutMs = Number(args.get("timeout-ms") ?? 420_000);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1_000) {
    throw new Error(`Invalid --timeout-ms: ${args.get("timeout-ms")}`);
  }
  const arms = (args.get("arms") ?? "team,native")
    .split(",")
    .map((value) => value.trim())
    .filter((value): value is Arm => value === "team" || value === "native");
  if (arms.length === 0) throw new Error("No valid arms selected (team|native).");
  const wanted = args.get("scenarios")?.split(",").map((value) => value.trim());
  const scenarios = SCENARIOS.filter(
    (scenario) => !wanted || wanted.includes(scenario.name),
  );
  if (scenarios.length === 0) throw new Error("No scenarios matched.");

  const repoRoot = path.resolve(import.meta.dir, "..");
  const results: RunResult[] = [];

  for (const scenario of scenarios) {
    for (const arm of arms) {
      const scratchDir = await writeScratch(scenario, arm, repoRoot);
      const prompt = `${scenario.goal}\n\n${scenario.armInstructions[arm]}`;
      console.log(`[eval] starting ${scenario.name} (${arm}) in ${scratchDir}`);
      const startedAt = Date.now();
      const run = await runOpencode(scratchDir, model, prompt, timeoutMs);
      const durationMs = Date.now() - startedAt;

      let judged = run.stdout;
      if (scenario.outputFile) {
        try {
          judged += "\n" + (await readFile(path.join(scratchDir, scenario.outputFile), "utf8"));
        } catch {
          // Missing output file simply fails its checks.
        }
      }
      const normalized = normalize(judged);
      const checksPassed = scenario.checks.filter((check) =>
        normalized.includes(normalize(check)),
      );
      const checksFailed = scenario.checks.filter(
        (check) => !checksPassed.includes(check),
      );
      const result: RunResult = {
        scenario: scenario.name,
        arm,
        model,
        durationMs,
        exitCode: run.code,
        timedOut: run.timedOut,
        score: checksPassed.length / scenario.checks.length,
        checksPassed,
        checksFailed,
        toolEvents: countToolEvents(run.stdout),
        scratchDir,
      };
      results.push(result);
      console.log(`[eval] result ${JSON.stringify(result)}`);
      if (run.code !== 0) {
        console.error(`[eval] stderr tail: ${run.stderr.slice(-2000)}`);
      }
    }
  }

  console.log("\n| Scenario | Arm | Score | Seconds | Tool events | Exit |");
  console.log("|---|---|---|---|---|---|");
  for (const result of results) {
    console.log(
      `| ${result.scenario} | ${result.arm} | ${result.score.toFixed(2)} | ${(result.durationMs / 1000).toFixed(1)} | ${result.toolEvents} | ${result.exitCode ?? "killed"} |`,
    );
  }

  const outPath = args.get("out");
  if (outPath) {
    await writeFile(outPath, JSON.stringify(results, null, 2));
    console.log(`[eval] wrote ${outPath}`);
  }

  if (args.get("strict") === "true") {
    const failed = results.filter((result) => result.score < 1 || result.exitCode !== 0);
    if (failed.length > 0) {
      console.error(`[eval] strict mode: ${failed.length} run(s) incomplete`);
      process.exitCode = 1;
    }
  }
}

await main();
