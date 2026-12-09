/**
 * Coverage gate (#33): runs the test suite under Bun's lcov coverage and
 * fails if `src/` line/function coverage drops below the recorded baseline.
 * The baseline only ratchets up: after adding tests, raise it with
 * `bun run scripts/coverage.ts --update-baseline` (refuses to lower it).
 *
 * This script is part of `bun run check` (and therefore CI). The suite runs
 * twice per check (plain + coverage) — a few seconds, accepted for a gate
 * that cannot be bypassed by editing the check command.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASELINE_LINES_PCT = 91.64;
const BASELINE_FUNCS_PCT = 96.84;

const repoRoot = join(import.meta.dir, "..");
const updateBaseline = process.argv.includes("--update-baseline");

const coverageDir = mkdtempSync(join(tmpdir(), "agent-teams-coverage-"));
// Exit only after the finally below has removed the temp dir: calling
// process.exit() inside the try would skip that cleanup on failure paths.
let exitCode = 0;
try {
  const proc = Bun.spawnSync({
    cmd: [
      "bun",
      "test",
      "--coverage",
      "--coverage-reporter=lcov",
      `--coverage-dir=${coverageDir}`,
    ],
    cwd: repoRoot,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (proc.exitCode !== 0) {
    console.error(`[coverage] test suite failed (exit ${proc.exitCode})`);
    exitCode = 1;
  } else {
    const lcov = readFileSync(join(coverageDir, "lcov.info"), "utf8");
    const files = parseLcov(lcov).filter((file) =>
      file.path.startsWith("src/"),
    );
    const totals = files.reduce(
      (acc, file) => ({
        linesFound: acc.linesFound + file.linesFound,
        linesHit: acc.linesHit + file.linesHit,
        funcsFound: acc.funcsFound + file.funcsFound,
        funcsHit: acc.funcsHit + file.funcsHit,
      }),
      { linesFound: 0, linesHit: 0, funcsFound: 0, funcsHit: 0 },
    );
    const linesPct = pct(totals.linesHit, totals.linesFound);
    const funcsPct = pct(totals.funcsHit, totals.funcsFound);

    console.log("[coverage] src/ totals:");
    for (const file of files) {
      console.log(
        `  ${file.path.padEnd(28)} lines ${pct(file.linesHit, file.linesFound).toFixed(2)}%  funcs ${pct(file.funcsHit, file.funcsFound).toFixed(2)}%`,
      );
    }
    console.log(
      `[coverage] src/ lines ${linesPct.toFixed(2)}% (baseline ${BASELINE_LINES_PCT}%), funcs ${funcsPct.toFixed(2)}% (baseline ${BASELINE_FUNCS_PCT}%)`,
    );

    if (
      files.length === 0 ||
      totals.linesFound === 0 ||
      totals.funcsFound === 0
    ) {
      // Fail closed: an empty lcov filter must never pass the gate (or
      // ratchet a baseline) on the strength of a vacuous percentage.
      console.error(
        `[coverage] FAIL: no src/ coverage data found (files=${files.length}, linesFound=${totals.linesFound}, funcsFound=${totals.funcsFound}); refusing to pass on an empty lcov filter.`,
      );
      exitCode = 1;
    } else if (updateBaseline) {
      exitCode = updateBaselines(linesPct, funcsPct);
    } else {
      let failed = false;
      if (linesPct < BASELINE_LINES_PCT) {
        console.error(
          `[coverage] FAIL: line coverage ${linesPct.toFixed(2)}% is below the ${BASELINE_LINES_PCT}% baseline. Add tests, or if coverage legitimately moved, adjust the baseline in scripts/coverage.ts deliberately.`,
        );
        failed = true;
      }
      if (funcsPct < BASELINE_FUNCS_PCT) {
        console.error(
          `[coverage] FAIL: function coverage ${funcsPct.toFixed(2)}% is below the ${BASELINE_FUNCS_PCT}% baseline.`,
        );
        failed = true;
      }
      if (failed) {
        exitCode = 1;
      } else {
        console.log("[coverage] gate passed");
      }
    }
  }
} finally {
  rmSync(coverageDir, { recursive: true, force: true });
}
process.exitCode = exitCode;

function pct(hit: number, found: number): number {
  return found === 0 ? 0 : (hit / found) * 100;
}

function parseLcov(text: string): Array<{
  path: string;
  linesFound: number;
  linesHit: number;
  funcsFound: number;
  funcsHit: number;
}> {
  const files: Array<{
    path: string;
    linesFound: number;
    linesHit: number;
    funcsFound: number;
    funcsHit: number;
  }> = [];
  let current: (typeof files)[number] | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith("SF:")) {
      current = {
        path: line.slice(3),
        linesFound: 0,
        linesHit: 0,
        funcsFound: 0,
        funcsHit: 0,
      };
      files.push(current);
    } else if (current && line.startsWith("LF:")) {
      current.linesFound = Number(line.slice(3)) || 0;
    } else if (current && line.startsWith("LH:")) {
      current.linesHit = Number(line.slice(3)) || 0;
    } else if (current && line.startsWith("FNF:")) {
      current.funcsFound = Number(line.slice(4)) || 0;
    } else if (current && line.startsWith("FNH:")) {
      current.funcsHit = Number(line.slice(4)) || 0;
    }
  }
  return files;
}

function updateBaselines(linesPct: number, funcsPct: number): number {
  // Floor to two decimals so the gate passes exactly at the recorded value.
  const lines = Math.floor(linesPct * 100) / 100;
  const funcs = Math.floor(funcsPct * 100) / 100;
  if (lines < BASELINE_LINES_PCT || funcs < BASELINE_FUNCS_PCT) {
    console.error(
      `[coverage] refusing to lower the baseline (measured lines ${lines}%, funcs ${funcs}%). The baseline only ratchets up; edit scripts/coverage.ts deliberately if a reduction is truly intended.`,
    );
    return 1;
  }
  const scriptPath = join(import.meta.dir, "coverage.ts");
  const source = readFileSync(scriptPath, "utf8");
  const updated = source
    .replace(
      /^const BASELINE_LINES_PCT = .*$/m,
      `const BASELINE_LINES_PCT = ${lines};`,
    )
    .replace(
      /^const BASELINE_FUNCS_PCT = .*$/m,
      `const BASELINE_FUNCS_PCT = ${funcs};`,
    );
  if (updated === source) {
    console.error("[coverage] baseline constants not found; not writing");
    return 1;
  }
  writeFileSync(scriptPath, updated);
  console.log(
    `[coverage] baseline updated to lines ${lines}%, funcs ${funcs}% in scripts/coverage.ts`,
  );
  return 0;
}
