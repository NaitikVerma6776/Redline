import assert from "node:assert/strict";
import { access, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { currentSha } from "../src/adapters/git.js";
import { runCommand } from "../src/adapters/process.js";
import { loadConfig } from "../src/config.js";
import { assertIssueEligible, runFixEngine } from "../src/fix/engine.js";
import { extractTirionError, type TirionFixRunner } from "../src/fix/tirion-runner.js";
import { parseTirionJsonl, summarizeToolEvidence } from "../src/fix/tools.js";
import { isTransientFailure } from "../src/workflow/retry.js";
import { redlinePaths } from "../src/paths.js";
import { dedupeByKey, parseAndTriageIssue, sortByPriority } from "../src/scan/parse.js";
import type { ScanReport, ScannedIssue } from "../src/scan/types.js";

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function sonarIssue(overrides: Record<string, unknown> = {}) {
  return {
    key: "AaFixture1",
    rule: "javascript:S1764",
    severity: "MAJOR",
    type: "BUG",
    component: "NaitikVerma6776_nightshift:sample.js",
    message: "Correct one of the identical sub-expressions.",
    status: "OPEN",
    line: 2,
    ...overrides,
  };
}

function issueFromSonar(overrides: Record<string, unknown> = {}): ScannedIssue {
  return parseAndTriageIssue(sonarIssue(overrides), "NaitikVerma6776_nightshift");
}

function issue(overrides: Partial<ScannedIssue> = {}): ScannedIssue {
  return { ...issueFromSonar(), ...overrides };
}

function scan(rawIssues: Record<string, unknown>[]): ScanReport {
  const issues = sortByPriority(
    dedupeByKey(rawIssues.map((item) => parseAndTriageIssue(item, "NaitikVerma6776_nightshift"))),
  );
  return {
    repository: "NaitikVerma6776/nightshift",
    projectKey: "NaitikVerma6776_nightshift",
    analysisId: "fixture-analysis",
    scannedAt: new Date().toISOString(),
    totalIssues: issues.length,
    countsByType: {},
    countsBySeverity: {},
    issues,
    manualReview: issues.filter((item) => item.manualReview),
    scannerStatus: "success",
    eligibleForPhase2C: issues.some((item) => item.eligibleForPhase2C),
    error: null,
  };
}

function scanRecords(issues: ScannedIssue[]): ScanReport {
  return {
    repository: "NaitikVerma6776/nightshift",
    projectKey: "NaitikVerma6776_nightshift",
    analysisId: "fixture-analysis",
    scannedAt: new Date().toISOString(),
    totalIssues: issues.length,
    countsByType: {},
    countsBySeverity: {},
    issues,
    manualReview: issues.filter((item) => item.manualReview),
    scannerStatus: "success",
    eligibleForPhase2C: issues.some((item) => item.eligibleForPhase2C),
    error: null,
  };
}

async function createFixtureRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "redline-fix-repo-"));
  await runCommand("git", ["init", "-b", "main", repo]);
  await runCommand("git", ["-C", repo, "config", "user.name", "Redline Test"]);
  await runCommand("git", ["-C", repo, "config", "user.email", "redline-test@example.com"]);
  await runCommand("git", ["-C", repo, "config", "commit.gpgsign", "false"]);
  await writeFile(
    join(repo, "sample.js"),
    "export function max(a, b) {\n  if (a > a) {\n    return a;\n  }\n  return b;\n}\n",
    "utf8",
  );
  await writeFile(
    join(repo, "sample.test.js"),
    "import { max } from './sample.js';\nif (max(3, 1) !== 3) process.exit(1);\n",
    "utf8",
  );
  await writeFile(
    join(repo, "package.json"),
    JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node sample.test.js" } }, null, 2),
    "utf8",
  );
  await runCommand("git", ["-C", repo, "add", "."]);
  const commit = await runCommand("git", ["-C", repo, "commit", "-m", "fixture"]);
  assert.equal(commit.exitCode, 0, commit.stderr);
  return repo;
}

function toolJsonl(includeEdit: boolean): string {
  const events: Array<{ type: string; data: Record<string, unknown> }> = [
    {
      type: "tool_call_started",
      data: { call_id: "read-1", name: "read_slice", arguments: { requests: [{ path: "sample.js" }, { path: "sample.test.js" }] } },
    },
    {
      type: "tool_call_completed",
      data: {
        call_id: "read-1",
        tool_name: "read_slice",
        status: "Success",
        content: { results: [{ path: "sample.js", text: "if (a > a)" }, { path: "sample.test.js" }] },
      },
    },
  ];
  if (includeEdit) {
    events.push(
      {
        type: "tool_call_started",
        data: { call_id: "edit-1", name: "apply_patch", arguments: { operations: [{ path: "sample.js" }] } },
      },
      {
        type: "tool_call_completed",
        data: {
          call_id: "edit-1",
          tool_name: "apply_patch",
          status: "Success",
          content: { files: [{ path: "sample.js", changed: true }] },
        },
      },
    );
  }
  return events.map((event) => JSON.stringify(event)).join("\n");
}

const GOOGLE_503_ERROR =
  "provider request failed: Google rejected request (UNAVAILABLE): This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.; gave up after 2 reconnect attempts over 187s; try again";

function runner(options: {
  readonly edit?: boolean;
  readonly fix?: boolean;
  readonly timedOut?: boolean;
  readonly claimOnly?: boolean;
  readonly exitCode?: number;
  readonly error?: string | null;
}): TirionFixRunner {
  return async (request) => {
    const failed = options.exitCode !== undefined && options.exitCode !== 0;
    const events = options.claimOnly || failed ? [] : parseTirionJsonl(toolJsonl(options.edit !== false));
    if (!options.claimOnly && !failed && options.edit !== false) {
      const next = options.fix === false
        ? "export function max(a, b) {\n  return 0;\n}\n"
        : "export function max(a, b) {\n  if (a > b) {\n    return a;\n  }\n  return b;\n}\n";
      await writeFile(join(request.worktreePath, "sample.js"), next, "utf8");
    }
    const evidence = summarizeToolEvidence(events);
    return {
      exitCode: options.timedOut ? 1 : (options.exitCode ?? 0),
      timedOut: options.timedOut === true,
      resultToolCalls: options.claimOnly || failed ? 0 : evidence.toolCalls,
      finalText: failed ? "" : "I fixed the file.",
      evidence,
      stdoutPath: join(request.evidenceDir, "tirion-stdout.jsonl"),
      resultPath: join(request.evidenceDir, "tirion-result.json"),
      error: options.error ?? null,
    };
  };
}

async function runOnFixture(scanReport: ScanReport, tirion: TirionFixRunner) {
  const repo = await createFixtureRepo();
  const paths = redlinePaths(await mkdtemp(join(tmpdir(), "redline-fix-runtime-")));
  const before = await currentSha(repo);
  const report = await runFixEngine(loadConfig(), paths, scanReport, {
    repoPath: repo,
    defaultBranch: "main",
    startPoint: "main",
    worktreeRoot: await mkdtemp(join(tmpdir(), "redline-worktrees-")),
    runner: tirion,
  });
  return { repo, paths, before, report };
}

test("zero eligible issues starts no autonomous fix", async () => {
  const { report, before, repo } = await runOnFixture(scan([]), runner({}));
  assert.equal(report.started, false);
  assert.equal(report.status, "no_eligible_issue");
  assert.equal(report.reason, "No autonomous fix was started.");
  assert.equal(report.issueKey, null);
  assert.equal(await currentSha(repo), before);
});

test("invalid or risky issues are rejected before Tirion starts", async () => {
  const risky = issueFromSonar({ key: "AaVuln", type: "VULNERABILITY" });
  assert.equal(risky.manualReview, true);
  assert.throws(() => assertIssueEligible(risky), /manual review|not eligible/);
  const mislabeled = issue({
    key: "AaBad",
    category: "VULNERABILITY",
    type: "VULNERABILITY",
    eligibleForPhase2C: true,
    manualReview: false,
  });
  const { report } = await runOnFixture(scanRecords([mislabeled]), runner({}));
  assert.equal(report.started, false);
  assert.equal(report.status, "rejected");
});

test("successful fixture fix requires investigation, tool calls, and passing tests", async () => {
  const { report, repo, before, paths } = await runOnFixture(scan([sonarIssue()]), runner({ edit: true, fix: true }));
  assert.equal(report.status, "succeeded");
  assert.equal(report.issueKey, "AaFixture1");
  assert.ok(report.toolCalls >= 2);
  assert.equal(report.testPassed, true);
  assert.equal(await currentSha(repo), before);
  assert.ok(report.worktreePath);
  const changed = await readFile(join(report.worktreePath ?? "", "sample.js"), "utf8");
  assert.match(changed, /a > b/);
  const prompt = await readFile(join(report.evidenceDir ?? "", "tirion-prompt.txt"), "utf8");
  assert.match(prompt, /if \(a > a\)/);
  assert.match(prompt, /sample.test.js/);
  const toolEvents = await readFile(join(report.evidenceDir ?? "", "tool-events.json"), "utf8");
  assert.match(toolEvents, /read_slice/);
  assert.match(toolEvents, /apply_patch/);
  assert.match(toolEvents, /investigatedBeforeEdit": true/);
  const relevant = await readFile(join(report.evidenceDir ?? "", "relevant-test-output.txt"), "utf8");
  assert.match(relevant, /node sample.test.js/);
  assert.equal(await exists(join(paths.evidence, "phase-2c-fix-report.json")), true);
});

test("a textual claim without tool calls is rejected", async () => {
  const { report } = await runOnFixture(scan([sonarIssue()]), runner({ claimOnly: true }));
  assert.equal(report.status, "failed");
  assert.match(report.reason, /no genuine tool calls/);
  assert.equal(report.testPassed, null);
});

test("failed tests reject the proposed fix and clean up the worktree", async () => {
  const { report, repo } = await runOnFixture(scan([sonarIssue()]), runner({ edit: true, fix: false }));
  assert.equal(report.status, "failed");
  assert.match(report.reason, /tests failed/);
  assert.equal(report.testPassed, false);
  const worktrees = await runCommand("git", ["-C", repo, "worktree", "list"]);
  assert.equal(worktrees.stdout.includes("redline-fix-AaFixture1"), false);
});

test("Tirion timeout fails the fix and preserves the default branch", async () => {
  const { report, repo, before } = await runOnFixture(scan([sonarIssue()]), runner({ timedOut: true }));
  assert.equal(report.status, "failed");
  assert.match(report.reason, /timed out/);
  assert.equal(report.testPassed, null);
  assert.equal(await currentSha(repo), before);
});

test("Tirion exit 1 preserves a sanitized Google 503 provider error and leaves tests not run", async () => {
  const previous = process.env.SONAR_TOKEN;
  process.env.SONAR_TOKEN = "sonar-secret-value";
  try {
    const { report, paths, repo, before } = await runOnFixture(
      scan([sonarIssue()]),
      runner({
        exitCode: 1,
        error: `${GOOGLE_503_ERROR} token=sonar-secret-value AIzaSyDummyKeyValue1234567890`,
      }),
    );
    assert.equal(report.status, "failed");
    assert.match(report.reason, /Tirion exited 1/);
    assert.match(report.reason, /UNAVAILABLE/);
    assert.match(report.reason, /high demand/);
    assert.equal(report.reason.includes("sonar-secret-value"), false);
    assert.equal(report.reason.includes("AIzaSyDummyKeyValue1234567890"), false);
    assert.match(report.reason, /\[redacted\]/);
    assert.equal(report.testPassed, null);
    assert.equal(await currentSha(repo), before);
    const { readdir } = await import("node:fs/promises");
    const logs = await readdir(paths.runs);
    const log = await readFile(join(paths.runs, logs.find((name) => name.startsWith("phase2c-")) ?? ""), "utf8");
    assert.match(log, /UNAVAILABLE/);
    assert.equal(log.includes("sonar-secret-value"), false);
    assert.equal(await exists(join(report.evidenceDir ?? "", "relevant-test-output.txt")), false);
    assert.equal(isTransientFailure(report.reason), true);
  } finally {
    if (previous === undefined) {
      delete process.env.SONAR_TOKEN;
    } else {
      process.env.SONAR_TOKEN = previous;
    }
  }
});

test("Tirion result and stderr errors are extracted without credentials", () => {
  const fromResult = extractTirionError(
    JSON.stringify({ error: `${GOOGLE_503_ERROR} AIzaSyDummyKeyValue1234567890` }),
    "error: fallback",
  );
  assert.match(fromResult ?? "", /UNAVAILABLE/);
  assert.equal((fromResult ?? "").includes("AIzaSyDummyKeyValue1234567890"), false);
  const fromStderr = extractTirionError(null, `tirion: session sess_example\nerror: ${GOOGLE_503_ERROR}\n`);
  assert.equal(fromStderr, GOOGLE_503_ERROR);
  assert.equal(isTransientFailure("Tirion exited 1. permission denied"), false);
  assert.equal(isTransientFailure("Tirion exited 1. HTTP 503 server5xx capacity"), true);
});

test("execution log records the fix attempt", async () => {
  const { paths } = await runOnFixture(scan([]), runner({}));
  const { readdir } = await import("node:fs/promises");
  const logs = await readdir(paths.runs);
  assert.ok(logs.some((name) => name.startsWith("phase2c-")));
  const log = await readFile(join(paths.runs, logs[0] ?? ""), "utf8");
  assert.match(log, /fix_start/);
  assert.match(log, /fix_skipped/);
});

test("worktree creation uses an isolated branch", async () => {
  const { report } = await runOnFixture(scan([sonarIssue()]), runner({ edit: true, fix: true }));
  assert.equal(report.branch, "redline/fix-AaFixture1");
  assert.notEqual(report.branch, "main");
  assert.equal(await exists(report.worktreePath ?? ""), true);
});
