import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createIsolatedWorktree, currentSha } from "../src/adapters/git.js";
import { runCommand } from "../src/adapters/process.js";
import { spawnOwnedProcess } from "../src/adapters/owned-process.js";
import { beginProcessTracking, cleanupOwnedProcesses } from "../src/adapters/process-tree.js";
import { loadBoundEvidence } from "../src/fix/evidence-identity.js";
import { worktreeLocation } from "../src/fix/worktree-owner.js";
import {
  REPOSITORY_TEST_TIMEOUT_MS,
  repositoryTestFailureReason,
  runRelevantRepositoryTests,
  runRepositoryTests,
} from "../src/adapters/tests.js";
import { loadConfig } from "../src/config.js";
import { assertIssueEligible, runFixEngine } from "../src/fix/engine.js";
import { extractTirionError, type TirionFixRunner } from "../src/fix/tirion-runner.js";
import { parseTirionJsonl, summarizeToolEvidence } from "../src/fix/tools.js";
import {
  DEFAULT_TIRION_TIMEOUT_SECONDS,
  TIRION_PARENT_TIMEOUT_GRACE_SECONDS,
} from "../src/fix/tirion-runner.js";
import { isRetryableFixFailure, isTransientFailure } from "../src/workflow/retry.js";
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
  const commit = await runCommand("git", ["-C", repo, "-c", "commit.gpgsign=false", "commit", "-m", "fixture"]);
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
      processId: null,
      cleanupVerified: true,
      trackedProcesses: [],
    };
  };
}

async function runOnFixture(scanReport: ScanReport, tirion: TirionFixRunner, workflowId = "shift-fixture") {
  const repo = await createFixtureRepo();
  const paths = redlinePaths(await mkdtemp(join(tmpdir(), "redline-fix-runtime-")));
  const before = await currentSha(repo);
  const report = await runFixEngine(loadConfig(), paths, scanReport, {
    repoPath: repo,
    defaultBranch: "main",
    startPoint: "main",
    worktreeRoot: await mkdtemp(join(tmpdir(), "redline-worktrees-")),
    workflowId,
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
  assert.match(relevant, /exitCode=0/);
  assert.match(relevant, /timedOut=false/);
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
  assert.match(report.reason, /Exit code/);
  assert.equal(report.testPassed, false);
  assert.deepEqual(report.changedFiles, ["sample.js"]);
  const worktrees = await runCommand("git", ["-C", repo, "worktree", "list"]);
  assert.equal(worktrees.stdout.includes("redline-fix-AaFixture1"), false);
});

test("Tirion timeout without edits fails, leaves tests not run, and writes a failure report", async () => {
  const { report, repo, before, paths } = await runOnFixture(
    scan([sonarIssue()]),
    runner({ timedOut: true, edit: false }),
  );
  assert.equal(report.status, "failed");
  assert.match(report.reason, /timed out/);
  assert.equal(report.testPassed, null);
  assert.deepEqual(report.changedFiles, []);
  assert.equal(report.worktreePath, null);
  assert.equal(await currentSha(repo), before);
  assert.equal(await exists(join(paths.evidence, "phase-2c-fix-report.json")), true);
  assert.equal(await exists(join(report.evidenceDir ?? "", "fix-report.json")), true);
  const saved = JSON.parse(await readFile(join(report.evidenceDir ?? "", "fix-report.json"), "utf8")) as {
    testPassed: boolean | null;
    changedFiles: string[];
  };
  assert.equal(saved.testPassed, null);
  assert.deepEqual(saved.changedFiles, []);
});

test("Tirion timeout after a real edit keeps the worktree and records changed files", async () => {
  const { report, repo, before } = await runOnFixture(scan([sonarIssue()]), runner({ timedOut: true, edit: true, fix: true }));
  assert.equal(await currentSha(repo), before);
  assert.deepEqual(report.changedFiles, ["sample.js"]);
  assert.ok(report.worktreePath);
  assert.equal(await exists(report.worktreePath ?? ""), true);
  const changed = await readFile(join(report.worktreePath ?? "", "sample.js"), "utf8");
  assert.match(changed, /a > b/);
  assert.equal(report.testPassed, true);
  assert.equal(report.status, "succeeded");
  const worktrees = await runCommand("git", ["-C", repo, "worktree", "list"]);
  assert.equal(worktrees.stdout.includes("redline-fix-AaFixture1"), true);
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
  assert.equal(report.branch, "redline/fix-shift-fixture-AaFixture1");
  assert.notEqual(report.branch, "main");
  assert.equal(await exists(report.worktreePath ?? ""), true);
});

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function writeTestRepo(script: string, files: Record<string, string> = {}): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "redline-test-adapter-"));
  await writeFile(
    join(repo, "package.json"),
    JSON.stringify({ name: "test-adapter-fixture", type: "module", scripts: { test: script } }, null, 2),
    "utf8",
  );
  for (const [name, contents] of Object.entries(files)) {
    await writeFile(join(repo, name), contents, "utf8");
  }
  return repo;
}

test("a genuinely passing repository test run returns success", async () => {
  const repo = await writeTestRepo("node sample.test.js", {
    "sample.test.js": "console.log('pass-fixture');\n",
    "sample.js": "export const value = 1;\n",
  });
  const relevant = await runRelevantRepositoryTests(repo, "sample.js");
  assert.equal(relevant.passed, true);
  assert.equal(relevant.timedOut, false);
  assert.equal(relevant.exitCode, 0);
  const suite = await runRepositoryTests(repo);
  assert.equal(suite.passed, true);
  assert.equal(suite.timedOut, false);
  assert.equal(suite.exitCode, 0);
});

test("a genuinely failing repository test run returns failure", async () => {
  const repo = await writeTestRepo("node sample.test.js", {
    "sample.test.js": "console.error('fail-fixture');\nprocess.exit(2);\n",
    "sample.js": "export const value = 1;\n",
  });
  const relevant = await runRelevantRepositoryTests(repo, "sample.js");
  assert.equal(relevant.passed, false);
  assert.equal(relevant.timedOut, false);
  assert.equal(relevant.exitCode, 2);
  assert.equal(
    repositoryTestFailureReason(relevant, "fix"),
    "Repository tests failed after the proposed fix. Exit code 2.",
  );
  const suite = await runRepositoryTests(repo);
  assert.equal(suite.passed, false);
  assert.equal(suite.timedOut, false);
  assert.notEqual(suite.exitCode, 0);
});

test("the default Tirion timeout is 900 seconds and the parent timeout stays longer", async () => {
  assert.equal(DEFAULT_TIRION_TIMEOUT_SECONDS, 900);
  assert.equal(TIRION_PARENT_TIMEOUT_GRACE_SECONDS, 15);
  assert.ok(DEFAULT_TIRION_TIMEOUT_SECONDS + TIRION_PARENT_TIMEOUT_GRACE_SECONDS > DEFAULT_TIRION_TIMEOUT_SECONDS);
  let seen = 0;
  const { report } = await runOnFixture(scan([sonarIssue()]), async (request) => {
    seen = request.timeoutSeconds;
    return runner({ edit: true, fix: true })(request);
  });
  assert.equal(seen, 900);
  assert.equal(report.status, "succeeded");
});

test("a retained edited worktree is not recreated or discarded", async () => {
  const repo = await createFixtureRepo();
  const paths = redlinePaths(await mkdtemp(join(tmpdir(), "redline-fix-runtime-")));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "redline-worktrees-"));
  const first = await runFixEngine(loadConfig(), paths, scan([sonarIssue()]), {
    repoPath: repo,
    defaultBranch: "main",
    startPoint: "main",
    worktreeRoot,
    workflowId: "shift-retain",
    runner: runner({ timedOut: true, edit: true, fix: false }),
  });
  assert.equal(first.status, "failed");
  assert.match(first.reason, /tests failed/);
  assert.deepEqual(first.changedFiles, ["sample.js"]);
  assert.ok(first.worktreePath);
  assert.equal(await exists(first.worktreePath ?? ""), true);

  let tirionCalls = 0;
  const second = await runFixEngine(loadConfig(), paths, scan([sonarIssue()]), {
    repoPath: repo,
    defaultBranch: "main",
    startPoint: "main",
    worktreeRoot,
    workflowId: "shift-retain",
    runner: async (request) => {
      tirionCalls += 1;
      return runner({ edit: true, fix: true })(request);
    },
  });
  assert.equal(tirionCalls, 0);
  assert.equal(second.worktreePath, first.worktreePath);
  assert.equal(await exists(first.worktreePath ?? ""), true);
  const changed = await readFile(join(first.worktreePath ?? "", "sample.js"), "utf8");
  assert.match(changed, /return 0/);
});

test("Tirion child processes are stopped before retained-worktree tests run", async () => {
  let childPid = 0;
  const { report } = await runOnFixture(scan([sonarIssue()]), async (request) => {
    await writeFile(
      join(request.worktreePath, "sample.js"),
      "export function max(a, b) {\n  if (a > b) {\n    return a;\n  }\n  return b;\n}\n",
      "utf8",
    );
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    childPid = child.pid ?? 0;
    const events = parseTirionJsonl(toolJsonl(true));
    const evidence = summarizeToolEvidence(events);
    return {
      exitCode: 143,
      timedOut: true,
      resultToolCalls: evidence.toolCalls,
      finalText: "timed out after edit",
      evidence,
      stdoutPath: join(request.evidenceDir, "tirion-stdout.jsonl"),
      resultPath: join(request.evidenceDir, "tirion-result.json"),
      error: "interrupted by termination signal (SIGTERM)",
      processId: child.pid ?? null,
      cleanupVerified: true,
      trackedProcesses: [],
    };
  });
  assert.ok(childPid > 0);
  assert.equal(processIsAlive(childPid), false);
  assert.equal(report.status, "succeeded");
  assert.equal(report.testPassed, true);
  assert.equal(await exists(join(report.evidenceDir ?? "", "relevant-test-output.txt")), true);
});

test("each fix attempt writes isolated evidence and a failure report", async () => {
  const repo = await createFixtureRepo();
  const paths = redlinePaths(await mkdtemp(join(tmpdir(), "redline-fix-runtime-")));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "redline-worktrees-"));
  const options = {
    repoPath: repo,
    defaultBranch: "main",
    startPoint: "main",
    worktreeRoot,
    workflowId: "shift-evidence",
  };
  const first = await runFixEngine(loadConfig(), paths, scan([sonarIssue()]), {
    ...options,
    runner: runner({ exitCode: 1, error: GOOGLE_503_ERROR }),
  });
  const firstPrompt = await readFile(join(first.evidenceDir ?? "", "tirion-prompt.txt"), "utf8");
  const second = await runFixEngine(loadConfig(), paths, scan([sonarIssue()]), {
    ...options,
    runner: runner({ timedOut: true, edit: false }),
  });
  assert.notEqual(first.evidenceDir, second.evidenceDir);
  assert.equal(await readFile(join(first.evidenceDir ?? "", "tirion-prompt.txt"), "utf8"), firstPrompt);
  assert.equal(await exists(join(first.evidenceDir ?? "", "fix-report.json")), true);
  assert.equal(await exists(join(second.evidenceDir ?? "", "fix-report.json")), true);
  assert.equal(await exists(join(first.evidenceDir ?? "", "tool-events.json")), true);
  assert.equal(await exists(join(second.evidenceDir ?? "", "tool-events.json")), true);
  const dirs = (await readdir(paths.evidence)).filter((name) => name.startsWith("phase2c-shift-evidence-AaFixture1-"));
  assert.equal(dirs.length, 2);
});

test("provider failures without edits stay retryable and edited timeouts do not", () => {
  assert.equal(
    isRetryableFixFailure({
      status: "failed",
      reason: GOOGLE_503_ERROR,
      changedFiles: [],
    }),
    true,
  );
  assert.equal(
    isRetryableFixFailure({
      status: "failed",
      reason: "Tirion timed out. interrupted by termination signal (SIGTERM)",
      changedFiles: ["sample.js"],
    }),
    false,
  );
  assert.equal(
    isRetryableFixFailure({
      status: "failed",
      reason: "Repository tests failed after the proposed fix. Exit code 2.",
      changedFiles: ["sample.js"],
    }),
    false,
  );
  assert.equal(isTransientFailure("Repository tests failed after the proposed fix. Exit code 2."), false);
});

test("a timed-out repository test is reported as timeout and leaves no child process", async () => {
  assert.ok(REPOSITORY_TEST_TIMEOUT_MS >= 300_000);
  const repo = await writeTestRepo("node hang.js", {
    "hang.js": [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "writeFileSync('child.pid', String(child.pid));",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
  });
  const result = await runRepositoryTests(repo, 2_000);
  assert.equal(result.timedOut, true);
  assert.equal(result.passed, false);
  assert.notEqual(result.exitCode, 0);
  assert.equal(
    repositoryTestFailureReason(result, "fix"),
    "Repository tests timed out after the proposed fix.",
  );
  assert.equal(
    repositoryTestFailureReason(result, "proposal"),
    "Repository tests timed out before proposal.",
  );
  assert.equal(isTransientFailure(repositoryTestFailureReason(result, "fix")), false);

  const pidPath = join(repo, "child.pid");
  assert.equal(await exists(pidPath), true);
  const childPid = Number.parseInt(await readFile(pidPath, "utf8"), 10);
  assert.equal(Number.isFinite(childPid), true);
  const deadline = Date.now() + 3_000;
  while (processIsAlive(childPid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(processIsAlive(childPid), false);
});

test("two workflows fixing the same issue cannot share a worktree", async () => {
  const repo = await createFixtureRepo();
  const paths = redlinePaths(await mkdtemp(join(tmpdir(), "redline-fix-runtime-")));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "redline-worktrees-"));
  const first = await runFixEngine(loadConfig(), paths, scan([sonarIssue()]), {
    repoPath: repo,
    defaultBranch: "main",
    startPoint: "main",
    worktreeRoot,
    workflowId: "shift-one",
    runner: runner({ timedOut: true, edit: true, fix: false }),
  });
  assert.equal(first.status, "failed");
  assert.ok(first.worktreePath);
  const firstEdit = await readFile(join(first.worktreePath ?? "", "sample.js"), "utf8");
  assert.match(firstEdit, /return 0/);

  let secondCalls = 0;
  const second = await runFixEngine(loadConfig(), paths, scan([sonarIssue()]), {
    repoPath: repo,
    defaultBranch: "main",
    startPoint: "main",
    worktreeRoot,
    workflowId: "shift-two",
    runner: async (request) => {
      secondCalls += 1;
      return runner({ edit: true, fix: true })(request);
    },
  });
  assert.equal(secondCalls, 1);
  assert.equal(second.status, "succeeded");
  assert.notEqual(second.worktreePath, first.worktreePath);
  assert.equal(await exists(first.worktreePath ?? ""), true);
  assert.equal(await readFile(join(first.worktreePath ?? "", "sample.js"), "utf8"), firstEdit);
  assert.match(second.worktreePath ?? "", /shift-two/);
});

test("an old worktree cannot be adopted by a new workflow", async () => {
  const repo = await createFixtureRepo();
  const paths = redlinePaths(await mkdtemp(join(tmpdir(), "redline-fix-runtime-")));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "redline-worktrees-"));
  const oldPath = join(worktreeRoot, "redline-fix-AaFixture1");
  await createIsolatedWorktree({
    repo,
    worktreePath: oldPath,
    branch: "redline/fix-AaFixture1",
    startPoint: "main",
    defaultBranch: "main",
  });
  await writeFile(join(oldPath, "sample.js"), "export function max(a, b) {\n  return 0;\n}\n", "utf8");

  let calls = 0;
  const report = await runFixEngine(loadConfig(), paths, scan([sonarIssue()]), {
    repoPath: repo,
    defaultBranch: "main",
    startPoint: "main",
    worktreeRoot,
    workflowId: "shift-new",
    runner: async (request) => {
      calls += 1;
      assert.notEqual(request.worktreePath, oldPath);
      return runner({ edit: true, fix: true })(request);
    },
  });
  assert.equal(calls, 1);
  assert.equal(report.status, "succeeded");
  assert.equal(await exists(oldPath), true);
  assert.match(await readFile(join(oldPath, "sample.js"), "utf8"), /return 0/);
});

test("an unowned worktree at the expected path is rejected", async () => {
  const repo = await createFixtureRepo();
  const paths = redlinePaths(await mkdtemp(join(tmpdir(), "redline-fix-runtime-")));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "redline-worktrees-"));
  const location = worktreeLocation(worktreeRoot, "shift-unowned", "AaFixture1");
  await createIsolatedWorktree({
    repo,
    worktreePath: location.worktreePath,
    branch: location.branch,
    startPoint: "main",
    defaultBranch: "main",
  });
  await writeFile(join(location.worktreePath, "sample.js"), "export function max() {\n  return 1;\n}\n", "utf8");
  const report = await runFixEngine(loadConfig(), paths, scan([sonarIssue()]), {
    repoPath: repo,
    defaultBranch: "main",
    startPoint: "main",
    worktreeRoot,
    workflowId: "shift-unowned",
    runner: runner({ edit: true, fix: true }),
  });
  assert.equal(report.status, "failed");
  assert.match(report.reason, /unowned worktree/);
  assert.equal(report.testPassed, null);
  assert.equal(await exists(location.worktreePath), true);
});

test("evidence from another workflow is rejected", async () => {
  const repo = await createFixtureRepo();
  const paths = redlinePaths(await mkdtemp(join(tmpdir(), "redline-fix-runtime-")));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "redline-worktrees-"));
  const first = await runFixEngine(loadConfig(), paths, scan([sonarIssue()]), {
    repoPath: repo,
    defaultBranch: "main",
    startPoint: "main",
    worktreeRoot,
    workflowId: "shift-owner",
    runner: runner({ timedOut: true, edit: true, fix: false }),
  });
  assert.ok(first.evidenceDir);
  const identityPath = join(first.evidenceDir ?? "", "identity.json");
  const identity = JSON.parse(await readFile(identityPath, "utf8")) as { workflowId: string };
  identity.workflowId = "shift-other";
  await writeFile(identityPath, `${JSON.stringify(identity, null, 2)}\n`, "utf8");

  const second = await runFixEngine(loadConfig(), paths, scan([sonarIssue()]), {
    repoPath: repo,
    defaultBranch: "main",
    startPoint: "main",
    worktreeRoot,
    workflowId: "shift-owner",
    runner: runner({ edit: true, fix: true }),
  });
  assert.equal(second.status, "failed");
  assert.match(second.reason, /different workflow/);
  assert.equal(second.testPassed, null);
  assert.equal(await exists(join(second.evidenceDir ?? "", "relevant-test-output.txt")), false);
});

test("evidence with a mismatched worktree or attempt ID is rejected", async () => {
  const dir = await mkdtemp(join(tmpdir(), "redline-evidence-"));
  const expected = {
    workflowId: "shift-a",
    issueKey: "AaFixture1",
    worktreePath: join(dir, "worktree-a"),
    attemptId: "attempt-1",
    baseSha: "abc123",
    repoPath: join(dir, "repo"),
  };
  await writeFile(join(dir, "identity.json"), `${JSON.stringify({ ...expected, worktreePath: join(dir, "worktree-b") }, null, 2)}\n`);
  await writeFile(
    join(dir, "tool-events.json"),
    `${JSON.stringify({ toolCalls: 2, readCalls: 1, editCalls: 1, events: [], investigatedBeforeEdit: true }, null, 2)}\n`,
  );
  await assert.rejects(() => loadBoundEvidence(dir, expected), /different worktree/);

  await writeFile(join(dir, "identity.json"), `${JSON.stringify({ ...expected, attemptId: "attempt-2" }, null, 2)}\n`);
  await assert.rejects(() => loadBoundEvidence(dir, expected), /different attempt/);
});

test("windows job spawn kills a detached child after its parent exits before tracking", async () => {
  if (process.platform !== "win32") {
    return;
  }
  const diagnosticDir = await mkdtemp(join(tmpdir(), "redline-job-orphan-"));
  const pidFile = join(diagnosticDir, "child.pid");
  const parentScript = [
    "import { spawn } from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    "try {",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });",
    "child.unref();",
    `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
    "} catch (error) {",
    "console.error(error.stack ?? error.message);",
    "process.exit(1);",
    "}",
    "process.exit(0);",
  ].join("");
  let owned: Awaited<ReturnType<typeof spawnOwnedProcess>> | null = null;
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let launchError: string | null = null;
  let childPidText: string | null = null;
  let parentExitCode: number | null = null;
  let closeError: string | null = null;
  try {
    owned = await spawnOwnedProcess(process.execPath, ["--input-type=module", "-e", parentScript]);
    owned.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    owned.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));

    const childDeadline = Date.now() + 8_000;
    while (!childPidText && Date.now() < childDeadline) {
      try {
        childPidText = (await readFile(pidFile, "utf8")).trim();
      } catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  } catch (error) {
    launchError = error instanceof Error ? error.message : String(error);
  } finally {
    if (owned) {
      try {
        await owned.close();
      } catch (error) {
        closeError = error instanceof Error ? error.message : String(error);
      }
      try {
        parentExitCode = await owned.exit;
      } catch (error) {
        closeError ??= error instanceof Error ? error.message : String(error);
      }
    }
  }

  const diagnostics = [
    `parentPid=${owned?.pid ?? "not-started"}`,
    `parentExitCode=${parentExitCode ?? "unknown"}`,
    `childPid=${childPidText ?? "not-written"}`,
    `launchError=${launchError ?? "<none>"}`,
    `closeError=${closeError ?? "<none>"}`,
    `stdout=${Buffer.concat(stdout).toString("utf8").trim() || "<empty>"}`,
    `stderr=${Buffer.concat(stderr).toString("utf8").trim() || "<empty>"}`,
  ].join("; ");
  assert.equal(launchError, null, `Owned parent spawn failed: ${diagnostics}`);
  assert.ok(childPidText, `Timed out waiting for child.pid: ${diagnostics}`);
  const childPid = Number.parseInt(childPidText, 10);
  assert.ok(Number.isInteger(childPid) && childPid > 0, `Invalid child PID: ${diagnostics}`);
  assert.equal(closeError, null, `Owned process cleanup failed: ${diagnostics}`);

  const goneDeadline = Date.now() + 5_000;
  while (processIsAlive(childPid) && Date.now() < goneDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(processIsAlive(owned?.pid ?? 0), false, `Owned parent is still running: ${diagnostics}`);
  assert.equal(processIsAlive(childPid), false, `Detached descendant is still running: ${diagnostics}`);
});

test("cleanup stays fail-closed when a parent dies before tracking", async () => {
  const pidFile = join(await mkdtemp(join(tmpdir(), "redline-untracked-orphan-")), "child.pid");
  const parentScript = [
    "import { spawn } from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });",
    "child.unref();",
    `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
    "process.exit(0);",
  ].join("");
  const parent = spawn(process.execPath, ["--input-type=module", "-e", parentScript], {
    stdio: "ignore",
    windowsHide: true,
  });
  assert.ok(parent.pid);
  await new Promise((resolve) => parent.on("close", resolve));
  const childPid = Number.parseInt(await readFile(pidFile, "utf8"), 10);
  try {
    const cleanup = await cleanupOwnedProcesses({ rootPid: parent.pid, persisted: [] });
    assert.equal(cleanup.verified, false);
    assert.match(cleanup.reason ?? "", /before its descendants could be tracked/);
  } finally {
    if (processIsAlive(childPid)) {
      try {
        process.kill(childPid);
      } catch {
        // The probe child may already have exited.
      }
    }
  }
});

test("a dead Tirion parent with surviving children is handled safely", async () => {
  const pidFile = join(await mkdtemp(join(tmpdir(), "redline-orphan-")), "child.pid");
  const parentScript = [
    "import { spawn } from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });",
    "child.unref();",
    `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
    "setTimeout(() => process.exit(0), 4000);",
  ].join("");
  const parent = spawn(process.execPath, ["--input-type=module", "-e", parentScript, pidFile], {
    stdio: "ignore",
    windowsHide: true,
  });
  assert.ok(parent.pid);
  const tracker = await beginProcessTracking(parent.pid);
  const childDeadline = Date.now() + 8_000;
  while (!(await exists(pidFile)) && Date.now() < childDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const childPid = Number.parseInt(await readFile(pidFile, "utf8"), 10);
  const trackDeadline = Date.now() + 8_000;
  while (!tracker.trackedProcesses().some((item) => item.pid === childPid) && Date.now() < trackDeadline) {
    await tracker.snapshot();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(tracker.trackedProcesses().some((item) => item.pid === childPid), true);
  const parentDeadline = Date.now() + 8_000;
  while (processIsAlive(parent.pid) && Date.now() < parentDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(processIsAlive(parent.pid), false);
  assert.equal(processIsAlive(childPid), true);

  const { report } = await runOnFixture(scan([sonarIssue()]), async (request) => {
    const result = await runner({ edit: true, fix: true })(request);
    return { ...result, processId: parent.pid ?? null, cleanupVerified: true };
  });
  assert.equal(processIsAlive(childPid), false);
  assert.equal(report.status, "succeeded");
  assert.equal(report.testPassed, true);
});

test("cleanup failure prevents tests from running", async () => {
  const repo = await createFixtureRepo();
  const paths = redlinePaths(await mkdtemp(join(tmpdir(), "redline-fix-runtime-")));
  const report = await runFixEngine(loadConfig(), paths, scan([sonarIssue()]), {
    repoPath: repo,
    defaultBranch: "main",
    startPoint: "main",
    worktreeRoot: await mkdtemp(join(tmpdir(), "redline-worktrees-")),
    workflowId: "shift-cleanup-fail",
    runner: runner({ edit: true, fix: true }),
    cleanupProcesses: async () => ({
      verified: false,
      remaining: [{ pid: 1, startedAt: "unknown" }],
      tracked: [{ pid: 1, startedAt: "unknown" }],
      reason: "Tirion descendant processes were still running after cleanup.",
    }),
  });
  assert.equal(report.status, "failed");
  assert.match(report.reason, /cleanup could not be verified|still running/);
  assert.equal(report.testPassed, null);
  assert.equal(await exists(join(report.evidenceDir ?? "", "relevant-test-output.txt")), false);
});

test("retained-worktree attempts perform process cleanup", async () => {
  const repo = await createFixtureRepo();
  const paths = redlinePaths(await mkdtemp(join(tmpdir(), "redline-fix-runtime-")));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "redline-worktrees-"));
  const first = await runFixEngine(loadConfig(), paths, scan([sonarIssue()]), {
    repoPath: repo,
    defaultBranch: "main",
    startPoint: "main",
    worktreeRoot,
    workflowId: "shift-retain-clean",
    runner: runner({ timedOut: true, edit: true, fix: false }),
  });
  assert.equal(first.status, "failed");
  const location = worktreeLocation(worktreeRoot, "shift-retain-clean", "AaFixture1");
  const leftover = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  assert.ok(leftover.pid);
  const tracker = await beginProcessTracking(leftover.pid);
  const owner = JSON.parse(await readFile(location.ownerPath, "utf8")) as {
    trackedProcesses: Array<{ pid: number; startedAt: string }>;
  };
  owner.trackedProcesses = tracker.trackedProcesses();
  await writeFile(location.ownerPath, `${JSON.stringify(owner, null, 2)}\n`, "utf8");

  let cleaned = false;
  const second = await runFixEngine(loadConfig(), paths, scan([sonarIssue()]), {
    repoPath: repo,
    defaultBranch: "main",
    startPoint: "main",
    worktreeRoot,
    workflowId: "shift-retain-clean",
    runner: runner({ edit: true, fix: true }),
    cleanupProcesses: async (input) => {
      cleaned = true;
      assert.equal(input.persisted.some((item) => item.pid === leftover.pid), true);
      const { cleanupOwnedProcesses } = await import("../src/adapters/process-tree.js");
      return cleanupOwnedProcesses(input);
    },
  });
  assert.equal(cleaned, true);
  assert.equal(processIsAlive(leftover.pid ?? 0), false);
  assert.equal(second.testPassed, false);
});
