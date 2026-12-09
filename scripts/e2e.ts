/**
 * Real-server end-to-end test (#32).
 *
 * Phase A (default): boots a real OpenCode server (the pinned host version)
 * with this plugin loaded against isolated XDG state and real plugin
 * storage, then verifies host wiring that the fake-runtime suite cannot:
 * plugin load, tool/skill registration side effects, RPC registration and
 * reachability, the effective-config startup line, and session create/delete
 * on the real host. No model, no network model calls — runs in seconds.
 *
 * Phase B (`--live`): the full model workflow — spawn a teammate with a
 * result schema, create/assign/claim/complete a task, send, verify the
 * structured result through the lead, and disband — driven by a real model
 * against the same booted server. Requires credentials (see below) and is
 * intended for manual/nightly runs, NOT the default check.
 *
 * Usage:
 *   bun run e2e                # Phase A; skips (exit 0) if opencode is absent
 *   bun run e2e -- --strict    # Phase A; fails if the binary is missing/wrong
 *   OPENCODE_E2E_MODEL=opencode-go/deepseek-v4.1-flash \
 *   OPENCODE_E2E_AUTH_JSON=$HOME/.local/share/opencode/auth.json \
 *     bun run e2e -- --live    # Phase B (needs model credentials)
 *
 * The OpenCode binary is located via $OPENCODE_BIN or PATH. CI installs the
 * pinned `@opencode/cli@2.4.5` (see .github/workflows/e2e.yml) and runs with
 * --strict. Phase B credentials are seeded into the isolated data dir from
 * either $OPENCODE_E2E_AUTH_JSON (an auth.json file) or $OPENCODE_E2E_SEED_DB
 * (a consistent sqlite backup of opencode.db, e.g. produced with
 * `sqlite3 ~/.local/share/opencode/opencode.db ".backup /tmp/opencode.db"`;
 * verified locally 2026-12-09 — this machine stores credentials in the DB,
 * not a file). Treat either seed as a secret; never commit it. A spend
 * backstop is applied in the scratch config via maxMemberCostUsd.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dir, "..");
const args = new Set(process.argv.slice(2));
const strict = args.has("--strict");
const live = args.has("--live");
const keepScratch = args.has("--keep-scratch");

class E2eFailure extends Error {}

function fail(message: string): never {
  throw new E2eFailure(message);
}

async function binaryVersion(binary: string): Promise<string | undefined> {
  return await new Promise((resolve) => {
    const child = spawn(binary, ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on("error", () => resolve(undefined));
    child.on("close", () => {
      const match = /(\d+\.\d+\.\d+)/.exec(out);
      resolve(match?.[1]);
    });
  });
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function writeScratch(): Promise<string> {
  let base = "/tmp/opencode";
  try {
    await access(base);
  } catch {
    base = tmpdir();
  }
  const dir = await mkdtemp(path.join(base, "agent-teams-e2e-"));
  for (const sub of ["config", "data", "state", "cache"]) {
    await mkdir(path.join(dir, sub), { recursive: true });
  }
  await mkdir(path.join(dir, "project"), { recursive: true });
  const seedDb = process.env.OPENCODE_E2E_SEED_DB;
  if (seedDb) {
    const { copyFile } = await import("node:fs/promises");
    await mkdir(path.join(dir, "data", "opencode"), { recursive: true });
    await copyFile(seedDb, path.join(dir, "data", "opencode", "opencode.db"));
    console.log("[e2e] seeded isolated DB from OPENCODE_E2E_SEED_DB");
  }
  const config: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
    // Object form carries the spend backstop for the live phase.
    plugins: [{ package: repoRoot, options: { maxMemberCostUsd: 1 } }],
    // Headless server has no TTY to answer "ask" rules; allow team actions.
    permissions: ["send", "interrupt", "remove", "disband", "task:create", "task:update", "task:delete", "task:reassign"].map(
      (resource) => ({ action: "team", resource, effect: "allow" }),
    ),
  };
  await writeFile(
    path.join(dir, "project", "opencode.json"),
    JSON.stringify(config, null, 2),
  );
  return dir;
}

function stopServer(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    timer.unref?.();
    child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

interface Boot {
  baseUrl: string;
  authHeader: string;
  scratch: string;
  projectDir: string;
  serverLog: () => string;
  server: ChildProcess;
  env: NodeJS.ProcessEnv;
}

async function bootServer(binary: string): Promise<Boot> {
  const scratch = await writeScratch();
  const port = await freePort();
  const password = crypto.randomUUID();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_CONFIG_HOME: path.join(scratch, "config"),
    XDG_DATA_HOME: path.join(scratch, "data"),
    XDG_STATE_HOME: path.join(scratch, "state"),
    XDG_CACHE_HOME: path.join(scratch, "cache"),
    OPENCODE_SERVER_PASSWORD: password,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
  };
  const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  let log = "";
  const server = spawn(
    binary,
    ["serve", "--hostname", "127.0.0.1", "--port", String(port), "--print-logs"],
    { cwd: path.join(scratch, "project"), env, stdio: ["ignore", "pipe", "pipe"] },
  );
  const capture = (chunk: Buffer) => {
    log += chunk.toString();
    if (log.length > 400_000) log = log.slice(-400_000);
  };
  server.stdout.on("data", capture);
  server.stderr.on("data", capture);
  server.on("error", (error) => {
    console.error("[e2e] server spawn error", error);
  });
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    authHeader,
    scratch,
    projectDir: path.join(scratch, "project"),
    serverLog: () => log,
    server,
    env,
  };
}

async function api(
  boot: Boot,
  pathname: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; text: string }> {
  const response = await fetch(`${boot.baseUrl}${pathname}`, {
    method: init.method ?? "GET",
    headers: {
      authorization: boot.authHeader,
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(10_000),
  });
  return { status: response.status, text: await response.text() };
}

function locationQuery(boot: Boot): string {
  return `?location%5Bdirectory%5D=${encodeURIComponent(boot.projectDir)}`;
}

async function poll(
  description: string,
  timeoutMs: number,
  check: () => Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  fail(`timed out waiting for ${description}${lastError ? ` (last error: ${String(lastError)})` : ""}`);
}

async function rpc(
  boot: Boot,
  method: string,
  input: Record<string, unknown>,
): Promise<{ status: number; json: any }> {
  const { status, text } = await api(
    boot,
    `/api/rpc/opencode.agent-teams/${method}${locationQuery(boot)}`,
    { method: "POST", body: { input } },
  );
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status, json };
}

async function phaseA(boot: Boot, expectedVersion: string): Promise<void> {
  await poll("server /api/info", 30_000, async () => {
    const { status, text } = await api(boot, "/api/info");
    if (status !== 200) return false;
    if (!text.includes(expectedVersion)) {
      fail(`server version mismatch: expected ${expectedVersion} in /api/info, got ${text.slice(0, 200)}`);
    }
    return true;
  });
  console.log(`[e2e] server up at ${boot.baseUrl} (version ${expectedVersion})`);

  // Plugin RPC reachable and answering against real storage (readiness race:
  // /api/info 200 precedes plugin registration, so poll with a deadline).
  await poll("plugin RPC state", 30_000, async () => {
    const { status, json } = await rpc(boot, "state", { teamID: "ses_e2e_absent" });
    return status === 200 && json?.output?.found === false;
  });
  console.log("[e2e] plugin RPC state answered found:false against real storage");

  await poll("plugin list contains opencode-agent-teams", 30_000, async () => {
    const { status, text } = await api(boot, `/api/plugin${locationQuery(boot)}`);
    return status === 200 && text.includes("opencode-agent-teams");
  });
  console.log("[e2e] host reports opencode-agent-teams plugin active");

  await poll("plugin load log lines", 10_000, async () => {
    const log = boot.serverLog();
    return log.includes("loading plugin") && log.includes("effective config:");
  });
  console.log("[e2e] server log shows plugin load and effective config");

  // Real session lifecycle on the host.
  const created = await api(boot, "/api/session", {
    method: "POST",
    body: { title: "e2e boot probe" },
  });
  if (created.status < 200 || created.status >= 300) {
    fail(`session create failed: ${created.status} ${created.text.slice(0, 300)}`);
  }
  let sessionID: string | undefined;
  try {
    const parsed = JSON.parse(created.text);
    sessionID = parsed?.data?.id ?? parsed?.id;
  } catch {
    sessionID = /"id"\s*:\s*"(ses_[^"]+)"/.exec(created.text)?.[1];
  }
  if (!sessionID) fail(`session create returned no id: ${created.text.slice(0, 300)}`);
  const deleted = await api(boot, `/api/session/${sessionID}`, { method: "DELETE" });
  if (deleted.status < 200 || deleted.status >= 300) {
    fail(`session delete failed: ${deleted.status} ${deleted.text.slice(0, 300)}`);
  }
  console.log("[e2e] real session create/delete ok");
}

function runOpencodeRun(
  boot: Boot,
  binary: string,
  sessionID: string,
  model: string,
  prompt: string,
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      binary,
      ["run", "--server", boot.baseUrl, "--session", sessionID, "--auto", "--model", model, prompt],
      { cwd: boot.projectDir, env: boot.env },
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

async function createSession(boot: Boot): Promise<string> {
  const created = await api(boot, "/api/session", {
    method: "POST",
    body: { title: "e2e lead" },
  });
  try {
    const parsed = JSON.parse(created.text);
    const id = parsed?.data?.id ?? parsed?.id;
    if (typeof id === "string" && id) return id;
  } catch {
    // fall through
  }
  fail(`session create failed: ${created.status} ${created.text.slice(0, 300)}`);
}

async function phaseB(boot: Boot, binary: string): Promise<void> {
  const model = process.env.OPENCODE_E2E_MODEL;
  if (!model) {
    fail("--live requires OPENCODE_E2E_MODEL (e.g. opencode-go/deepseek-v4.1-flash)");
  }
  const authPath = process.env.OPENCODE_E2E_AUTH_JSON;
  if (authPath) {
    const authDir = path.join(boot.scratch, "data", "opencode");
    await mkdir(authDir, { recursive: true });
    await writeFile(path.join(authDir, "auth.json"), await readFile(authPath, "utf8"));
    console.log("[e2e] seeded model credentials from OPENCODE_E2E_AUTH_JSON");
  }

  const leadID = await createSession(boot);
  console.log(`[e2e] lead session ${leadID}; driving live workflow with model ${model}`);

  const leadPrompt = [
    "Use the Agent Teams tools exactly as follows, with no extra commentary:",
    '1. Call team_spawn with name "tester", agent "general", task "You are an e2e probe. Wait for a task assignment message from the lead. Then claim the assigned task with team_task_update action claim, complete it with action complete and result {\\"answer\\": 42}, and finally team_send to lead with the single word done." and result_schema {"type":"object","properties":{"answer":{"type":"number"}},"required":["answer"],"additionalProperties":false}.',
    '2. Call team_task_create with subject "E2E probe" and owner "tester".',
    '3. Call team_wait with until "task_completed" for that task (timeout 240000).',
    "4. Reply with only a JSON object {\"taskID\": \"<id>\", \"status\": \"<status>\"} reporting the completed task.",
  ].join("\n");
  const run = await runOpencodeRun(boot, binary, leadID, model, leadPrompt, 420_000);
  if (run.timedOut || run.code !== 0) {
    fail(`lead workflow run failed (code=${run.code}, timedOut=${run.timedOut})\n${run.stdout.slice(-2000)}\n${run.stderr.slice(-2000)}`);
  }

  // Assert on RPC state, not model prose.
  let state: any;
  await poll("task completed via RPC state", 60_000, async () => {
    const { status, json } = await rpc(boot, "state", { teamID: leadID });
    state = json?.output?.state;
    return (
      status === 200 &&
      Array.isArray(state?.tasks) &&
      state.tasks.some((t: any) => t.status === "completed")
    );
  });
  const generation = state?.generation;
  if (typeof generation !== "string" || !generation) {
    fail(`state has no generation: ${JSON.stringify(state)?.slice(0, 300)}`);
  }
  console.log("[e2e] task completed (RPC state)");

  // RPC send exercises real permission injection on the server path.
  const sent = await rpc(boot, "send", {
    teamID: leadID,
    to: "tester",
    message: "e2e probe: please reply ok",
  });
  if (sent.status !== 200) {
    fail(`rpc send failed: ${sent.status} ${JSON.stringify(sent.json)?.slice(0, 300)}`);
  }
  console.log("[e2e] RPC send accepted (permission path)");

  // Structured result surfaced through the lead's team_result.
  const resultRun = await runOpencodeRun(
    boot,
    binary,
    leadID,
    model,
    'Call team_result for member "tester" and reply with ONLY the raw JSON it returns.',
    180_000,
  );
  if (!/"answer"\s*:\s*42/.test(resultRun.stdout)) {
    fail(`structured result answer 42 not found in lead output:\n${resultRun.stdout.slice(-2000)}`);
  }
  console.log("[e2e] structured result verified through team_result");

  const disbanded = await rpc(boot, "disband", {
    teamID: leadID,
    generation,
    deleteSessions: true,
    removeWorktrees: true,
  });
  if (disbanded.status !== 200) {
    fail(`rpc disband failed: ${disbanded.status} ${JSON.stringify(disbanded.json)?.slice(0, 300)}`);
  }
  await poll("team gone after disband", 30_000, async () => {
    const { status, json } = await rpc(boot, "state", { teamID: leadID });
    return status === 200 && json?.output?.found === false;
  });
  console.log("[e2e] disband verified (state found:false)");
}

async function main(): Promise<void> {
  const binary = process.env.OPENCODE_BIN ?? "opencode";
  const pkg = JSON.parse(
    await readFile(path.join(repoRoot, "package.json"), "utf8"),
  ) as { engines?: { opencode?: string } };
  const expectedVersion = pkg.engines?.opencode ?? "2.4.5";

  const version = await binaryVersion(binary);
  if (!version) {
    const message = `opencode binary not found (looked for "${binary}"); install @opencode/cli@${expectedVersion} or set OPENCODE_BIN`;
    if (strict || live) fail(message);
    console.log(`[e2e] SKIP: ${message}`);
    return;
  }
  if (version !== expectedVersion) {
    const message = `opencode version ${version} != pinned ${expectedVersion}`;
    if (strict || live) fail(message);
    console.log(`[e2e] SKIP: ${message} (run with --strict to fail)`);
    return;
  }

  const boot = await bootServer(binary);
  let ok = false;
  let failure: unknown;
  try {
    await phaseA(boot, expectedVersion);
    if (live) await phaseB(boot, binary);
    ok = true;
    console.log(`[e2e] PASS (${live ? "phase A + live phase B" : "phase A"})`);
  } catch (error) {
    failure = error;
  } finally {
    await stopServer(boot.server);
  }
  if (!ok) {
    console.error(
      `[e2e] FAIL: ${failure instanceof Error ? failure.message : String(failure)}`,
    );
    console.error(`[e2e] scratch kept at ${boot.scratch} (server log tail:\n${boot.serverLog().slice(-3000)})`);
    process.exit(1);
  }
  if (!keepScratch) {
    await rm(boot.scratch, { recursive: true, force: true });
  }
}

main().catch((error) => {
  if (error instanceof E2eFailure) {
    console.error(`[e2e] FAIL: ${error.message}`);
  } else {
    console.error("[e2e] unexpected failure", error);
  }
  process.exit(1);
});
