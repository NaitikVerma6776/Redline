import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, unlink, writeFile } from "node:fs/promises";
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
import {
  acquireLock,
  assertLockOwnedByWorkflow,
  lockPath,
  releaseLock,
} from "../src/workflow/lock.js";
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
import { issueFixBranch } from "../src/fix/worktree-owner.js";
import {
  addIssueFailure,
  acquireIssueStateLock,
  issueProcessingStatePath,
  readIssueProcessingState,
  updateIssueProcessingState,
  writeIssueProcessingState,
} from "../src/workflow/issue-state.js";
import { acquireRecoveryGuard } from "../src/workflow/recovery-lock.js";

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
    branch: issueFixBranch("AaFixture1"),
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

function emptyShiftOperations() {
  return {
    async findOpenPullRequest() {
      return undefined;
    },
    async scan() {
      return emptyScan();
    },
    async fix() {
      return noOpFix();
    },
    async propose() {
      return noOpProposal();
    },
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
  await assert.rejects(
    () => acquireLock(locks, "issue-AaFixture1", "wf-2"),
    /already held by workflow wf-1/,
  );
  await mkdir(locks, { recursive: true });
  await writeFile(join(locks, "issue-corrupt.json"), "{invalid-json", "utf8");
  await assert.rejects(
    () => acquireLock(locks, "issue-corrupt", "wf-3"),
    /malformed/,
  );

  const staleLockPath = lockPath(locks, "issue-stale");
  await writeFile(
    staleLockPath,
    JSON.stringify({
      key: "issue-stale",
      workflowId: "wf-dead",
      pid: 2_000_000_000,
      acquiredAt: new Date().toISOString(),
    }),
    "utf8",
  );
  const acquisitions = await Promise.allSettled([
    acquireLock(locks, "issue-stale", "wf-4"),
    acquireLock(locks, "issue-stale", "wf-5"),
  ]);
  const acquired = acquisitions.filter(
    (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof acquireLock>>> =>
      result.status === "fulfilled",
  );
  assert.equal(acquired.length, 1);
  const winningAcquisition = acquired[0];
  if (!winningAcquisition) {
    throw new Error("No workflow acquired the stale lock.");
  }
  const currentLock = JSON.parse(await readFile(staleLockPath, "utf8")) as { workflowId: string };
  assert.equal(currentLock.workflowId, winningAcquisition.value.workflowId);
  await releaseLock(locks, "issue-stale", winningAcquisition.value.workflowId);
});

test("workflow lock ownership requires an existing matching lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-lock-ownership-"));
  const locks = redlinePaths(root).locks;
  const key = "issue-AaFixture1";

  await assert.rejects(
    () => assertLockOwnedByWorkflow(locks, key, "wf-missing"),
    /is missing and cannot be verified/,
  );

  await acquireLock(locks, key, "wf-owner");
  await assert.rejects(
    () => assertLockOwnedByWorkflow(locks, key, "wf-other"),
    /owned by another active workflow/,
  );
  await assertLockOwnedByWorkflow(locks, key, "wf-owner");
  await releaseLock(locks, key, "wf-owner");
});

test("startShift releases the runner lock when startup logging fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-start-log-failure-"));
  const paths = redlinePaths(root);
  const workflowId = "shift-start-log-failure";
  await mkdir(shiftPaths(paths, workflowId).log, { recursive: true });

  await assert.rejects(() =>
    startShift(
      { config: loadConfig(), paths, repoPath: root },
      workflowId,
      emptyShiftOperations(),
    ),
  );
  await assert.rejects(
    () => readFile(lockPath(paths.locks, "runner"), "utf8"),
    { code: "ENOENT" },
  );
});

test("resumeShift releases the runner lock when recovery logging fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-resume-log-failure-"));
  const paths = redlinePaths(root);
  const workflowId = "shift-resume-log-failure";
  const runtime = { config: loadConfig(), paths, repoPath: root };
  const operations = emptyShiftOperations();
  await startShift(runtime, workflowId, operations);
  const checkpoint = await readSavedCheckpoint(shiftPaths(paths, workflowId).checkpoint);
  const logPath = shiftPaths(paths, workflowId).log;
  await unlink(logPath);
  await mkdir(logPath);

  await assert.rejects(() =>
    resumeShift(runtime, workflowId, checkpoint.checkpoint, operations),
  );
  await assert.rejects(
    () => readFile(lockPath(paths.locks, "runner"), "utf8"),
    { code: "ENOENT" },
  );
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
      async findOpenPullRequest() {
        return undefined;
      },
      async scan() {
        control.stopped = true;
        return emptyScan();
      },
      async fix() {
        return noOpFix();
      },
      async propose() {
        throw new Error("An empty scan must not invoke proposal.");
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
      async findOpenPullRequest() {
        return undefined;
      },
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
          branch: issueFixBranch("AaFixture1"),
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
          branch: issueFixBranch("AaFixture1"),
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
          async findOpenPullRequest() {
            return undefined;
          },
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
          { config: { ...loadConfig(), retryAttempts: 3, maxCorrectionAttempts: 3 }, paths, repoPath: root },
          "shift-tirion-503",
          {
            async findOpenPullRequest() {
              return undefined;
            },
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
    const issueState = await readIssueProcessingState(
      paths.workflows,
      "NaitikVerma6776/nightshift",
      "NaitikVerma6776_nightshift",
    );
    assert.equal(issueState.issues.AaFixture1?.failures, fixes);
    assert.equal(new Set(issueState.issues.AaFixture1?.failedAttemptIds).size, fixes);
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
          async findOpenPullRequest() {
            return undefined;
          },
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
          async findOpenPullRequest() {
            return undefined;
          },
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
          async findOpenPullRequest() {
            return undefined;
          },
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
    async findOpenPullRequest() {
      return undefined;
    },
    async scan() {
      return eligibleScan();
    },
    async fix(scan: ScanReport) {
      const issueKey = scan.issues[0]?.key ?? "";
      return {
        ...noOpFix(), status: "succeeded" as const, issueKey,
        branch: issueFixBranch(issueKey), testPassed: true,
      };
    },
    async propose(_scan: ScanReport, fix: FixAttemptReport) {
      proposals += 1;
      return {
        ...noOpProposal(), status: "succeeded" as const, issueKey: fix.issueKey,
        branch: fix.branch, pullRequestUrl: "https://github.com/NaitikVerma6776/nightshift/pull/9",
      };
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

test("issue state survives workflow restarts and prevents duplicate polling work", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-issue-restart-"));
  const paths = redlinePaths(root);
  let fixes = 0;
  let proposals = 0;
  const operations = {
    async scan() {
      return eligibleScan();
    },
    async fix(scan: ScanReport) {
      fixes += 1;
      const issueKey = scan.issues[0]?.key ?? "";
      return {
        ...failedFix(""),
        status: "succeeded" as const,
        reason: "fixture",
        issueKey,
        branch: issueFixBranch(issueKey),
        worktreePath: join(root, "fixture-worktree"),
        testPassed: true,
      };
    },
    async propose(_scan: ScanReport, fix: FixAttemptReport) {
      proposals += 1;
      return {
        ...noOpProposal(),
        started: true,
        status: "succeeded" as const,
        issueKey: fix.issueKey,
        branch: fix.branch,
        pullRequestUrl: "https://github.com/NaitikVerma6776/nightshift/pull/42",
        pullRequestCreated: true,
      };
    },
    async findOpenPullRequest() {
      return undefined;
    },
  };

  assert.equal((await startShift({ config: loadConfig(), paths, repoPath: root }, "shift-first", operations)).status, "succeeded");
  assert.equal((await startShift({ config: loadConfig(), paths, repoPath: root }, "shift-second", operations)).status, "succeeded");
  assert.equal(fixes, 1);
  assert.equal(proposals, 1);
  const persisted = await readIssueProcessingState(
    paths.workflows,
    "NaitikVerma6776/nightshift",
    "NaitikVerma6776_nightshift",
  );
  assert.equal(persisted.issues.AaFixture1?.status, "pr_open");
  assert.equal(persisted.issues.AaFixture1?.pullRequestUrl, "https://github.com/NaitikVerma6776/nightshift/pull/42");
});

test("an existing pull request is recorded before fix execution", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-existing-pr-"));
  const paths = redlinePaths(root);
  let fixes = 0;
  const result = await startShift({ config: loadConfig(), paths, repoPath: root }, "shift-existing-pr", {
    async scan() {
      return eligibleScan();
    },
    async fix() {
      fixes += 1;
      throw new Error("fix must not run when a PR already exists");
    },
    async propose() {
      return noOpProposal();
    },
    async findOpenPullRequest(branch) {
      assert.equal(branch, issueFixBranch("AaFixture1"));
      return { htmlUrl: "https://github.com/NaitikVerma6776/nightshift/pull/43" };
    },
  });
  assert.equal(result.status, "succeeded");
  assert.equal(fixes, 0);
  const persisted = await readIssueProcessingState(
    paths.workflows,
    "NaitikVerma6776/nightshift",
    "NaitikVerma6776_nightshift",
  );
  assert.equal(persisted.issues.AaFixture1?.status, "pr_open");
});

test("issue state and existing-PR lookup failures stop processing safely", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-issue-state-invalid-"));
  const paths = redlinePaths(root);
  let fixes = 0;
  await mkdir(paths.workflows, { recursive: true });
  await writeFile(issueProcessingStatePath(paths.workflows), "{invalid-json", "utf8");
  await assert.rejects(
    () => startShift({ config: loadConfig(), paths, repoPath: root }, "shift-corrupt-ledger", {
      async findOpenPullRequest() {
        return undefined;
      },
      async scan() {
        return eligibleScan();
      },
      async fix() {
        fixes += 1;
        return failedFix("should not run");
      },
      async propose() {
        return noOpProposal();
      },
    }),
    /workflow did not complete successfully/,
  );
  assert.equal(fixes, 0);
  assert.equal((await readWorkflowState(shiftPaths(paths, "shift-corrupt-ledger").state)).status, "failed");

  const lookupRoot = await mkdtemp(join(tmpdir(), "redline-issue-pr-unverified-"));
  const lookupPaths = redlinePaths(lookupRoot);
  await assert.rejects(
    () => startShift({ config: loadConfig(), paths: lookupPaths, repoPath: lookupRoot }, "shift-pr-lookup-failed", {
      async scan() {
        return eligibleScan();
      },
      async fix() {
        fixes += 1;
        return failedFix("should not run");
      },
      async propose() {
        return noOpProposal();
      },
      async findOpenPullRequest() {
        throw new Error("GitHub PR lookup unavailable");
      },
    }),
    /workflow did not complete successfully/,
  );
  assert.equal(fixes, 0);
  assert.equal((await readWorkflowState(shiftPaths(lookupPaths, "shift-pr-lookup-failed").state)).status, "failed");

  const activeRoot = await mkdtemp(join(tmpdir(), "redline-issue-active-"));
  const activePaths = redlinePaths(activeRoot);
  await writeIssueProcessingState(activePaths.workflows, {
    version: 1,
    repository: "NaitikVerma6776/nightshift",
    projectKey: "NaitikVerma6776_nightshift",
    issues: {
      AaFixture1: {
        status: "in_progress",
        failures: 0,
        failedAttemptIds: [],
        branch: issueFixBranch("AaFixture1"),
        pullRequestUrl: null,
        lastError: null,
      },
    },
  });
  await assert.rejects(
    () => startShift({ config: loadConfig(), paths: activePaths, repoPath: activeRoot }, "shift-active-issue", {
      async findOpenPullRequest() {
        return undefined;
      },
      async scan() {
        return eligibleScan();
      },
      async fix() {
        fixes += 1;
        return failedFix("should not run");
      },
      async propose() {
        return noOpProposal();
      },
    }),
    /workflow did not complete successfully/,
  );
  assert.equal(fixes, 0);
});

test("issue-state updates serialize concurrent writers and survive rereads", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-issue-state-concurrent-"));
  const paths = redlinePaths(root);
  const repository = "NaitikVerma6776/nightshift";
  const projectKey = "NaitikVerma6776_nightshift";
  const lockDir = join(paths.workflows, "issue-processing.lock");
  await mkdir(lockDir, { recursive: true });
  await writeFile(
    join(lockDir, "owner.json"),
    JSON.stringify({
      pid: 2_000_000_000,
      token: "stale-owner",
      acquiredAt: new Date().toISOString(),
    }),
    "utf8",
  );
  await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      updateIssueProcessingState(paths.workflows, repository, projectKey, (state) => ({
        ...state,
        issues: {
          ...state.issues,
          [`Issue${index}`]: {
            status: "failed",
            failures: 0,
            failedAttemptIds: [],
            branch: null,
            pullRequestUrl: null,
            lastError: null,
          },
        },
      })),
    ),
  );
  const reloaded = await readIssueProcessingState(paths.workflows, repository, projectKey);
  assert.equal(Object.keys(reloaded.issues).length, 8);
  await updateIssueProcessingState(paths.workflows, repository, projectKey, (state) => ({
    ...state,
    issues: {
      ...state.issues,
      AfterRestart: {
        status: "failed",
        failures: 0,
        failedAttemptIds: [],
        branch: null,
        pullRequestUrl: null,
        lastError: null,
      },
    },
  }));
  const afterRestart = await readIssueProcessingState(paths.workflows, repository, projectKey);
  assert.equal(Object.keys(afterRestart.issues).length, 9);
});

test("issue-state lock treats Windows EPERM for an existing lock directory as contention", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-issue-state-eperm-"));
  const paths = redlinePaths(root);
  await mkdir(paths.workflows, { recursive: true });
  const lockDir = join(paths.workflows, "issue-processing.lock");
  const ownerPath = join(lockDir, "owner.json");
  const releaseFirst = await acquireIssueStateLock(paths.workflows);
  let epermCollisions = 0;
  const secondAcquisition = acquireIssueStateLock(paths.workflows, {
    platform: "win32",
    mkdirImpl: async (path) => {
      try {
        await readFile(ownerPath, "utf8");
        epermCollisions += 1;
        throw Object.assign(new Error("simulated Windows existing-directory EPERM"), { code: "EPERM" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
        await mkdir(path);
      }
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 60));
  await releaseFirst();
  const releaseSecond = await secondAcquisition;

  assert.ok(epermCollisions > 0);
  await releaseSecond();
});

test("Windows EPERM on an occupied recovery guard is treated as lock contention", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-recovery-guard-eperm-"));
  const guardPath = join(root, "issue-processing.lock.recovery");
  const releaseFirst = await acquireRecoveryGuard(guardPath);
  let collisions = 0;
  let resolveRetryObserved: (() => void) | undefined;
  const retryObserved = new Promise<void>((resolve) => {
    resolveRetryObserved = resolve;
  });
  const secondAcquisition = acquireRecoveryGuard(guardPath, async (source, destination) => {
    try {
      await readFile(destination, "utf8");
      collisions += 1;
      if (collisions === 1) {
        throw Object.assign(new Error("simulated Windows hard-link collision"), { code: "EPERM" });
      }
      if (collisions === 2) {
        resolveRetryObserved?.();
      }
      throw Object.assign(new Error("simulated existing recovery guard"), { code: "EEXIST" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      await link(source, destination);
    }
  }).then(
    (release) => ({ release, error: null as unknown }),
    (error: unknown) => ({ release: null, error }),
  );

  await retryObserved;
  await releaseFirst();
  const acquired = await secondAcquisition;
  if (acquired.error) {
    throw acquired.error;
  }
  assert.ok(acquired.release);
  assert.ok(collisions > 0);
  await acquired.release();

  const missingGuardPath = join(root, "missing.recovery");
  await assert.rejects(
    () => acquireRecoveryGuard(missingGuardPath, async () => {
      throw Object.assign(new Error("simulated unrelated EPERM"), { code: "EPERM" });
    }),
    (error: unknown) => (error as NodeJS.ErrnoException).code === "EPERM",
  );
});

test("the same failed attempt increments an issue failure count only once", () => {
  const first = addIssueFailure(undefined, "workflow-1:fix:1", issueFixBranch("AaFixture1"), "failed");
  const repeated = addIssueFailure(first, "workflow-1:fix:1", issueFixBranch("AaFixture1"), "failed again");
  assert.equal(first.failures, 1);
  assert.equal(repeated.failures, 1);
  assert.deepEqual(repeated.failedAttemptIds, ["workflow-1:fix:1"]);
  const nextAttempt = addIssueFailure(repeated, "workflow-1:fix:2", issueFixBranch("AaFixture1"), "failed");
  assert.equal(nextAttempt.failures, 2);
});

test("issue failures persist across workflows and stop at maxCorrectionAttempts", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-issue-retries-"));
  const paths = redlinePaths(root);
  let fixes = 0;
  const config = { ...loadConfig(), retryAttempts: 1, maxCorrectionAttempts: 2 };
  const operations = {
    async findOpenPullRequest() {
      return undefined;
    },
    async scan() {
      return eligibleScan();
    },
    async fix() {
      fixes += 1;
      return failedFix("Tirion exited 1. permission denied");
    },
    async propose() {
      throw new Error("propose should not run after a failed fix");
    },
  };
  await assert.rejects(() => startShift({ config, paths, repoPath: root }, "shift-fail-1", operations), /permission denied/);
  await assert.rejects(() => startShift({ config, paths, repoPath: root }, "shift-fail-2", operations), /permission denied/);
  const third = await startShift({ config, paths, repoPath: root }, "shift-fail-3", {
    ...operations,
    async propose() {
      return noOpProposal();
    },
  });
  assert.equal(third.status, "succeeded");
  assert.equal(fixes, 2);
  const persisted = await readIssueProcessingState(
    paths.workflows,
    "NaitikVerma6776/nightshift",
    "NaitikVerma6776_nightshift",
  );
  assert.equal(persisted.issues.AaFixture1?.failures, 2);
});

test("proposal failures also count toward the per-issue retry limit", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-proposal-retries-"));
  const paths = redlinePaths(root);
  let fixes = 0;
  let proposals = 0;
  const config = { ...loadConfig(), retryAttempts: 1, maxCorrectionAttempts: 2 };
  const operations = {
    async findOpenPullRequest() {
      return undefined;
    },
    async scan() {
      return eligibleScan();
    },
    async fix(scan: ScanReport) {
      fixes += 1;
      const issueKey = scan.issues[0]?.key ?? "";
      return {
        ...failedFix(""),
        status: "succeeded" as const,
        issueKey,
        branch: issueFixBranch(issueKey),
        worktreePath: join(root, issueKey),
        testPassed: true,
      };
    },
    async propose(_scan: ScanReport, fix: FixAttemptReport) {
      if (!fix.issueKey) {
        return noOpProposal();
      }
      proposals += 1;
      return {
        ...noOpProposal(),
        started: true,
        status: "failed" as const,
        reason: "Proposal validation failed.",
        issueKey: fix.issueKey,
        branch: fix.branch,
      };
    },
  };
  await assert.rejects(() => startShift({ config, paths, repoPath: root }, "shift-proposal-fail-1", operations), /Proposal validation failed/);
  await assert.rejects(() => startShift({ config, paths, repoPath: root }, "shift-proposal-fail-2", operations), /Proposal validation failed/);
  const third = await startShift({ config, paths, repoPath: root }, "shift-proposal-fail-3", operations);
  assert.equal(third.status, "succeeded");
  assert.equal(fixes, 2);
  assert.equal(proposals, 2);
  const persisted = await readIssueProcessingState(
    paths.workflows,
    "NaitikVerma6776/nightshift",
    "NaitikVerma6776_nightshift",
  );
  assert.equal(persisted.issues.AaFixture1?.failures, 2);
});

test("unattended runner stops after maxIssues unique issues", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-max-issues-"));
  const paths = redlinePaths(root);
  let scans = 0;
  let fixes = 0;
  const operations = {
    async scan() {
      scans += 1;
      const key = scans === 1 ? "AaFixture1" : scans === 2 ? "BbFixture2" : "CcFixture3";
      const base = eligibleScan();
      const first = base.issues[0];
      assert.ok(first);
      return { ...base, issues: [{ ...first, key }], totalIssues: 1 };
    },
    async fix(scan: ScanReport) {
      fixes += 1;
      const issueKey = scan.issues[0]?.key ?? "";
      return {
        ...failedFix(""),
        status: "succeeded" as const,
        reason: "fixture",
        issueKey,
        branch: issueFixBranch(issueKey),
        worktreePath: join(root, issueKey),
        testPassed: true,
      };
    },
    async propose(_scan: ScanReport, fix: FixAttemptReport) {
      return {
        ...noOpProposal(),
        started: true,
        status: "succeeded" as const,
        issueKey: fix.issueKey,
        branch: fix.branch,
        pullRequestUrl: `https://github.com/NaitikVerma6776/nightshift/pull/${fix.issueKey}`,
      };
    },
    async findOpenPullRequest() {
      return undefined;
    },
  };
  const result = await runUnattendedShift({
    config: { ...loadConfig(), maxIssues: 2 },
    paths,
    repoPath: root,
    operations,
    maxRuntimeMs: 10_000,
    pollIntervalMs: 0,
    sleep: async () => undefined,
  });
  assert.equal(result.polls, 2);
  assert.equal(scans, 2);
  assert.equal(fixes, 2);
});
