import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";
import { redactSecrets } from "../src/log.js";
import { redlinePaths } from "../src/paths.js";
import type { FixAttemptReport } from "../src/fix/engine.js";
import type { ProposalReport } from "../src/propose/types.js";
import type { ScanReport } from "../src/scan/types.js";
import { resumeShift, shiftPaths, startShift } from "../src/workflow/engine.js";
import { acquireLock } from "../src/workflow/lock.js";
import { isRetryableFixFailure, isTransientFailure, withBoundedRetry } from "../src/workflow/retry.js";
import { createRunnerControl, runUnattendedShift } from "../src/workflow/runner.js";
import {
  createWorkflowState,
  decideRecovery,
  readWorkflowState,
  writeWorkflowState,
  workflowStatePath,
} from "../src/workflow/state.js";
import { readSavedCheckpoint } from "../src/checkpoint-file.js";

function emptyScan(): ScanReport {
  return {
    repository: "NaitikVerma6776/nightshift",
    projectKey: "NaitikVerma6776_nightshift",
    analysisId: "fixture-analysis",
    scannedAt: new Date().toISOString(),
    totalIssues: 0,
    countsByType: {},
    countsBySeverity: {},
    issues: [],
    manualReview: [],
    scannerStatus: "success",
    eligibleForPhase2C: false,
    error: null,
  };
}

function eligibleScan(): ScanReport {
  return {
    ...emptyScan(),
    totalIssues: 1,
    eligibleForPhase2C: true,
    issues: [
      {
        key: "AaFixture1",
        rule: "javascript:S1764",
        severity: "MAJOR",
        type: "BUG",
        category: "BUG",
        component: "NaitikVerma6776_nightshift:sample.js",
        filePath: "sample.js",
        line: 2,
        message: "Correct one of the identical sub-expressions.",
        status: "OPEN",
        priority: 330,
        manualReview: false,
        reviewReason: null,
        eligibleForPhase2C: true,
      },
    ],
  };
}

const GOOGLE_503_REASON =
  "Tirion exited 1. provider request failed: Google rejected request (UNAVAILABLE): This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.";

function failedFix(reason: string): FixAttemptReport {
  return {
    started: true,
    status: "failed",
    reason,
    issueKey: "AaFixture1",
    branch: "redline/fix-AaFixture1",
    worktreePath: null,
    changedFiles: [],
    testPassed: null,
    toolCalls: 2,
    defaultBranchShaBefore: "abc",
    defaultBranchShaAfter: "abc",
    evidenceDir: null,
  };
}

function noOpFix(): FixAttemptReport {
  return {
    started: false,
    status: "no_eligible_issue",
    reason: "No autonomous fix was started.",
    issueKey: null,
    branch: null,
    worktreePath: null,
    changedFiles: [],
    testPassed: null,
    toolCalls: 0,
    defaultBranchShaBefore: "",
    defaultBranchShaAfter: "",
    evidenceDir: null,
  };
}

function noOpProposal(): ProposalReport {
  return {
    started: false,
    status: "no_eligible_issue",
    reason: "No pull request was created.",
    issueKey: null,
    branch: null,
    commitSha: null,
    analysisId: null,
    qualityGate: null,
    issueResolved: null,
    newBlockingIssues: [],
    testsPassed: null,
    githubWriteAccess: true,
    pullRequestUrl: null,
    pullRequestCreated: false,
    defaultBranchShaBefore: "",
    defaultBranchShaAfter: "",
    mocked: true,
  };
}

async function readEffects(filePath: string): Promise<string[]> {
  try {
    const raw = await readFile(filePath, "utf8");
    return raw
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { step: string }).step);
  } catch {
    return [];
  }
}

test("workflow state persists without secrets and can be reloaded", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-state-"));
  const paths = redlinePaths(root);
  const state = createWorkflowState({
    workflowId: "wf-1",
    shiftId: "shift-1",
    repository: "NaitikVerma6776/nightshift",
    projectKey: "NaitikVerma6776_nightshift",
  });
  const previous = process.env.SONAR_TOKEN;
  process.env.SONAR_TOKEN = "sonar-secret-value";
  try {
    const saved = await writeWorkflowState(workflowStatePath(paths.workflows, "wf-1"), {
      ...state,
      failure: "token=sonar-secret-value",
    });
    const loaded = await readWorkflowState(workflowStatePath(paths.workflows, "wf-1"));
    assert.equal(saved.workflowId, "wf-1");
    assert.equal(loaded.failure?.includes("sonar-secret-value"), false);
    assert.match(loaded.failure ?? "", /\[redacted\]/);
    assert.equal(JSON.stringify(loaded).includes("sonar-secret-value"), false);
  } finally {
    if (previous === undefined) {
      delete process.env.SONAR_TOKEN;
    } else {
      process.env.SONAR_TOKEN = previous;
    }
  }
});

test("secret redaction removes token-shaped values from workflow text", () => {
  const redacted = redactSecrets("sqp_abcdefgh and ghp_abcdefghijk");
  assert.equal(redacted.includes("sqp_abcdefgh"), false);
  assert.equal(redacted.includes("ghp_abcdefghijk"), false);
});

test("bounded retries stop after the configured attempt limit", async () => {
  let attempts = 0;
  await assert.rejects(
    () =>
      withBoundedRetry(
        async () => {
          attempts += 1;
          throw new Error("SonarQube unavailable");
        },
        { attempts: 3, backoffMs: 1, sleep: async () => undefined },
      ),
    /unavailable/,
  );
  assert.equal(attempts, 3);
});

test("stale or incomplete workflow state requires explicit handling", async () => {
  const missingCheckpoint = decideRecovery({
    state: {
      ...createWorkflowState({
        workflowId: "wf-stale",
        shiftId: "shift-stale",
        repository: "NaitikVerma6776/nightshift",
        projectKey: "NaitikVerma6776_nightshift",
      }),
      status: "running",
    },
    checkpointPresent: false,
    stallMs: 1_000,
  });
  assert.equal(missingCheckpoint.action, "needs_human");

  const failedWithoutCheckpoint = decideRecovery({
    state: {
      ...createWorkflowState({
        workflowId: "wf-failed",
        shiftId: "shift-failed",
        repository: "NaitikVerma6776/nightshift",
        projectKey: "NaitikVerma6776_nightshift",
      }),
      status: "failed",
    },
    checkpointPresent: false,
    stallMs: 1_000,
  });
  assert.equal(failedWithoutCheckpoint.action, "needs_human");

  const root = await mkdtemp(join(tmpdir(), "redline-bad-state-"));
  const filePath = workflowStatePath(redlinePaths(root).workflows, "broken");
  await writeWorkflowState(filePath, createWorkflowState({
    workflowId: "broken",
    shiftId: "broken",
    repository: "NaitikVerma6776/nightshift",
    projectKey: "NaitikVerma6776_nightshift",
  }));
  await writeFile(filePath, "{not-json", "utf8");
  await assert.rejects(() => readWorkflowState(filePath));
});

test("an overlapping workflow for the same runner is refused", async () => {
  const decision = decideRecovery({
    state: {
      ...createWorkflowState({
        workflowId: "wf-overlap",
        shiftId: "shift-overlap",
        repository: "NaitikVerma6776/nightshift",
        projectKey: "NaitikVerma6776_nightshift",
      }),
      ownerPid: process.pid,
      status: "running",
    },
    checkpointPresent: true,
    stallMs: 60_000,
    currentPid: process.pid + 1,
  });
  assert.equal(decision.action, "refuse_overlap");

  const root = await mkdtemp(join(tmpdir(), "redline-lock-"));
  const locks = redlinePaths(root).locks;
  await acquireLock(locks, "issue-AaFixture1", "wf-1");
  await acquireLock(locks, "issue-AaFixture1", "wf-1");
});

test("graceful shutdown stops the unattended runner", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-shutdown-"));
  const control = createRunnerControl();
  const result = await runUnattendedShift({
    config: { ...loadConfig(), stallMs: 60_000 },
    paths: redlinePaths(root),
    repoPath: root,
    control,
    maxRuntimeMs: 5_000,
    pollIntervalMs: 20,
    operations: {
      async scan() {
        return emptyScan();
      },
      async fix() {
        return noOpFix();
      },
      async propose() {
        control.stopped = true;
        return noOpProposal();
      },
    },
    sleep: async () => undefined,
  });
  assert.equal(result.stopped, true);
  assert.ok(result.polls >= 1);
  const log = await readFile(join(root, "runs", "phase2e-shift.jsonl"), "utf8");
  assert.match(log, /runner_stop/);
});

test("restart recovery resumes an interrupted workflow without repeating the scan", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-recover-"));
  const childScript = fileURLToPath(new URL("../src/workflow/shift-child.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", childScript, root], {
    stdio: "ignore",
    cwd: process.cwd(),
  });
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });

  const started = Date.now();
  while (Date.now() - started < 20_000) {
    const effects = await readEffects(join(root, "effects.jsonl"));
    const paths = redlinePaths(root);
    try {
      const saved = await readSavedCheckpoint(shiftPaths(paths, "shift-child").checkpoint);
      if (effects.includes("scan") && saved.checkpoint.completedNodeIds.includes("scan")) {
        break;
      }
    } catch {
      // Wait until the scan checkpoint is on disk.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  child.kill("SIGKILL");
  await exited;

  const before = await readEffects(join(root, "effects.jsonl"));
  assert.equal(before.filter((step) => step === "scan").length, 1);
  const paths = redlinePaths(root);
  const saved = await readSavedCheckpoint(shiftPaths(paths, "shift-child").checkpoint);
  assert.equal(saved.checkpoint.completedNodeIds.includes("scan"), true);
  assert.equal(saved.checkpoint.nextNodeIds.includes("fix"), true);

  let scans = 0;
  let fixes = 0;
  const resumed = await resumeShift(
    { config: loadConfig(), paths, repoPath: root },
    "shift-child",
    saved.checkpoint,
    {
      async scan() {
        scans += 1;
        return {
          ...emptyScan(),
          totalIssues: 1,
          eligibleForPhase2C: true,
          issues: [
            {
              key: "AaFixture1",
              rule: "javascript:S1764",
              severity: "MAJOR",
              type: "BUG",
              category: "BUG",
              component: "NaitikVerma6776_nightshift:sample.js",
              filePath: "sample.js",
              line: 2,
              message: "Correct one of the identical sub-expressions.",
              status: "OPEN",
              priority: 330,
              manualReview: false,
              reviewReason: null,
              eligibleForPhase2C: true,
            },
          ],
        };
      },
      async fix() {
        fixes += 1;
        return {
          started: true,
          status: "succeeded",
          reason: "fixture",
          issueKey: "AaFixture1",
          branch: "redline/fix-AaFixture1",
          worktreePath: join(root, "worktree"),
          changedFiles: ["sample.js"],
          testPassed: true,
          toolCalls: 2,
          defaultBranchShaBefore: "abc",
          defaultBranchShaAfter: "abc",
          evidenceDir: null,
        };
      },
      async propose() {
        return {
          ...noOpProposal(),
          started: true,
          status: "succeeded",
          reason: "fixture proposal",
          issueKey: "AaFixture1",
          branch: "redline/fix-AaFixture1",
          pullRequestUrl: "https://github.com/NaitikVerma6776/nightshift/pull/9",
          pullRequestCreated: true,
        };
      },
    },
  );
  assert.equal(resumed.status, "succeeded");
  assert.equal(scans, 0);
  assert.equal(fixes, 1);
});

test("unavailable SonarQube analysis is retried a bounded number of times and is not reported as success", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-sonar-down-"));
  const paths = redlinePaths(root);
  let scans = 0;
  await assert.rejects(
    () =>
      startShift(
        { config: { ...loadConfig(), retryAttempts: 3 }, paths, repoPath: root },
        "shift-sonar-down",
        {
          async scan() {
            scans += 1;
            return {
              ...emptyScan(),
              scannerStatus: "failed",
              error: "SonarQube unavailable",
            };
          },
          async fix() {
            throw new Error("fix should not run after a failed scan");
          },
          async propose() {
            throw new Error("propose should not run after a failed scan");
          },
        },
      ),
    /unavailable/,
  );
  assert.equal(scans, 3);
  const state = await readWorkflowState(shiftPaths(paths, "shift-sonar-down").state);
  assert.equal(state.status, "failed");
  assert.match(state.failure ?? "", /unavailable/);
  assert.equal(state.attempts.scan, 3);
});

test("Google 503 provider failures are transient and permanent provider failures are not", () => {
  assert.equal(isTransientFailure(GOOGLE_503_REASON), true);
  assert.equal(isTransientFailure("Tirion exited 1. HTTP 503"), true);
  assert.equal(isTransientFailure("provider_retry server5xx"), true);
  assert.equal(isTransientFailure("provider capacity exhausted"), true);
  assert.equal(isTransientFailure("Tirion exited 1. permission denied"), false);
  assert.equal(isTransientFailure("Tirion exited 1. Google rejected request (INVALID_ARGUMENT): API key not valid."), false);
});

test("a transient Tirion provider failure is retried a bounded number of times and preserves the sanitized reason", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-tirion-503-"));
  const paths = redlinePaths(root);
  let fixes = 0;
  const previous = process.env.SONAR_TOKEN;
  process.env.SONAR_TOKEN = "sonar-secret-value";
  try {
    await assert.rejects(
      () =>
        startShift(
          { config: { ...loadConfig(), retryAttempts: 3 }, paths, repoPath: root },
          "shift-tirion-503",
          {
            async scan() {
              return eligibleScan();
            },
            async fix() {
              fixes += 1;
              return failedFix(`${GOOGLE_503_REASON} token=sonar-secret-value`);
            },
            async propose() {
              throw new Error("propose should not run after a failed fix");
            },
          },
        ),
      /UNAVAILABLE|high demand/,
    );
    assert.equal(fixes, 3);
    const state = await readWorkflowState(shiftPaths(paths, "shift-tirion-503").state);
    assert.equal(state.status, "failed");
    assert.equal(state.attempts.fix, 3);
    assert.match(state.failure ?? "", /Tirion exited 1/);
    assert.match(state.failure ?? "", /UNAVAILABLE/);
    assert.match(state.failure ?? "", /high demand/);
    assert.equal((state.failure ?? "").includes("sonar-secret-value"), false);
    assert.match(state.failure ?? "", /\[redacted\]/);
    const log = await readFile(shiftPaths(paths, "shift-tirion-503").log, "utf8");
    assert.match(log, /UNAVAILABLE/);
    assert.equal(log.includes("sonar-secret-value"), false);
  } finally {
    if (previous === undefined) {
      delete process.env.SONAR_TOKEN;
    } else {
      process.env.SONAR_TOKEN = previous;
    }
  }
});

test("an execution timeout after a code edit is not retried", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-tirion-timeout-edit-"));
  const paths = redlinePaths(root);
  let fixes = 0;
  await assert.rejects(
    () =>
      startShift(
        { config: { ...loadConfig(), retryAttempts: 3 }, paths, repoPath: root },
        "shift-tirion-timeout-edit",
        {
          async scan() {
            return eligibleScan();
          },
          async fix() {
            fixes += 1;
            return {
              ...failedFix("Tirion timed out. interrupted by termination signal (SIGTERM)"),
              changedFiles: ["sample.js"],
              worktreePath: join(root, "worktree"),
              testPassed: null,
            };
          },
          async propose() {
            throw new Error("propose should not run after a failed fix");
          },
        },
      ),
    /timed out/,
  );
  assert.equal(fixes, 1);
  assert.equal(
    isRetryableFixFailure({
      status: "failed",
      reason: "Tirion timed out. interrupted by termination signal (SIGTERM)",
      changedFiles: ["sample.js"],
    }),
    false,
  );
});

test("a genuine repository test failure is not retried as a provider failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-test-failure-"));
  const paths = redlinePaths(root);
  let fixes = 0;
  await assert.rejects(
    () =>
      startShift(
        { config: { ...loadConfig(), retryAttempts: 3 }, paths, repoPath: root },
        "shift-test-failure",
        {
          async scan() {
            return eligibleScan();
          },
          async fix() {
            fixes += 1;
            return {
              ...failedFix("Repository tests failed after the proposed fix. Exit code 2."),
              changedFiles: ["sample.js"],
              testPassed: false,
            };
          },
          async propose() {
            throw new Error("propose should not run after a failed fix");
          },
        },
      ),
    /tests failed/,
  );
  assert.equal(fixes, 1);
});

test("a permanent Tirion provider failure is not retried indefinitely", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-tirion-permanent-"));
  const paths = redlinePaths(root);
  let fixes = 0;
  await assert.rejects(
    () =>
      startShift(
        { config: { ...loadConfig(), retryAttempts: 3 }, paths, repoPath: root },
        "shift-tirion-permanent",
        {
          async scan() {
            return eligibleScan();
          },
          async fix() {
            fixes += 1;
            return failedFix("Tirion exited 1. Google rejected request (INVALID_ARGUMENT): API key not valid.");
          },
          async propose() {
            throw new Error("propose should not run after a failed fix");
          },
        },
      ),
    /INVALID_ARGUMENT|API key not valid/,
  );
  assert.equal(fixes, 1);
  const state = await readWorkflowState(shiftPaths(paths, "shift-tirion-permanent").state);
  assert.equal(state.status, "failed");
  assert.match(state.failure ?? "", /API key not valid/);
});

test("a completed proposal is not created again after recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-dup-"));
  const paths = redlinePaths(root);
  let proposals = 0;
  const operations = {
    async scan() {
      return emptyScan();
    },
    async fix() {
      return noOpFix();
    },
    async propose() {
      proposals += 1;
      return noOpProposal();
    },
  };
  const first = await startShift({ config: loadConfig(), paths, repoPath: root }, "shift-dup", operations);
  assert.equal(first.status, "succeeded");
  const state = await readWorkflowState(shiftPaths(paths, "shift-dup").state);
  const decision = decideRecovery({
    state,
    checkpointPresent: true,
    stallMs: 60_000,
  });
  assert.equal(decision.action, "skip_completed");
  assert.equal(proposals, 1);

  const completed = decideRecovery({
    state: {
      ...state,
      status: "failed",
      completedStages: ["scan", "select", "fix", "propose"],
      proposalStatus: "succeeded",
      pullRequestUrl: "https://github.com/NaitikVerma6776/nightshift/pull/9",
      issueKey: "AaFixture1",
    },
    checkpointPresent: true,
    stallMs: 60_000,
  });
  assert.equal(completed.action, "skip_completed");
});
