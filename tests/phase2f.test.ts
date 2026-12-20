import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadDashboardSnapshot } from "../src/dashboard/snapshot.js";
import { startDashboardServer } from "../src/dashboard/server.js";
import { redlinePaths } from "../src/paths.js";
import {
  createWorkflowState,
  writeWorkflowState,
  workflowStatePath,
  activeWorkflowPath,
  type WorkflowState,
} from "../src/workflow/state.js";

async function runtimeRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), "redline-dashboard-"));
}

async function writeActive(root: string, patch: Record<string, unknown>): Promise<void> {
  const paths = redlinePaths(root);
  const state = {
    ...createWorkflowState({
      workflowId: "shift-test",
      shiftId: "shift-test",
      repository: "NaitikVerma6776/nightshift",
      projectKey: "NaitikVerma6776_nightshift",
    }),
    ...patch,
  } as WorkflowState;
  await writeWorkflowState(workflowStatePath(paths.workflows, state.workflowId), state);
  await writeWorkflowState(activeWorkflowPath(paths.workflows), state);
}

test("dashboard empty state reports unavailable metrics instead of zero", async () => {
  const root = await runtimeRoot();
  const snapshot = await loadDashboardSnapshot({
    paths: redlinePaths(root),
    stallMs: 60_000,
    refreshMs: 5_000,
  });
  assert.equal(snapshot.overview.workflowStatus, "unavailable");
  assert.equal(snapshot.overview.totalScans.available, false);
  assert.equal(snapshot.overview.issuesDiscovered.available, false);
  assert.equal(snapshot.overview.fixesAttempted.available, false);
  assert.equal(snapshot.overview.pullRequestsCreated.available, false);
  assert.equal(snapshot.live.stage, "unavailable");
  assert.equal(snapshot.history.available, false);
  assert.equal(snapshot.safety.defaultBranchProtection, "Unavailable");
});

test("dashboard loads an active workflow from persisted state", async () => {
  const root = await runtimeRoot();
  await writeActive(root, {
    stage: "fix",
    status: "running",
    scanStatus: "success",
    completedStages: ["scan", "select"],
    issueKey: "AaFixture1",
  });
  const snapshot = await loadDashboardSnapshot({
    paths: redlinePaths(root),
    stallMs: 60_000,
    refreshMs: 5_000,
  });
  assert.equal(snapshot.overview.workflowStatus, "running");
  assert.equal(snapshot.live.stage, "fix");
  assert.equal(snapshot.live.workflowId, "shift-test");
  assert.equal(snapshot.live.progress, "1 of 3 stages complete");
});

test("dashboard loads a completed workflow and recorded scan totals", async () => {
  const root = await runtimeRoot();
  const paths = redlinePaths(root);
  await writeActive(root, {
    stage: "finished",
    status: "succeeded",
    scanStatus: "success",
    fixStatus: "no_eligible_issue",
    proposalStatus: "no_eligible_issue",
    completedStages: ["scan", "select", "fix", "propose", "report", "finished"],
  });
  await mkdir(paths.evidence, { recursive: true });
  await writeFile(
    join(paths.evidence, "phase-2b-scan-report.json"),
    JSON.stringify({
      repository: "NaitikVerma6776/nightshift",
      projectKey: "NaitikVerma6776_nightshift",
      analysisId: "analysis-1",
      scannedAt: "2026-12-19T07:20:35.574Z",
      totalIssues: 0,
      countsByType: {},
      countsBySeverity: {},
      issues: [],
      manualReview: [],
      scannerStatus: "success",
      eligibleForPhase2C: false,
      error: null,
    }),
    "utf8",
  );
  const snapshot = await loadDashboardSnapshot({
    paths,
    stallMs: 60_000,
    refreshMs: 5_000,
  });
  assert.equal(snapshot.live.stage, "completed");
  assert.equal(snapshot.overview.totalScans.available, true);
  assert.equal(snapshot.overview.issuesDiscovered.available, true);
  if (snapshot.overview.issuesDiscovered.available) {
    assert.equal(snapshot.overview.issuesDiscovered.value, 0);
  }
  assert.equal(snapshot.history.available, true);
  assert.equal(snapshot.history.items.length, 0);
});

test("dashboard loads a failed workflow and its error", async () => {
  const root = await runtimeRoot();
  await writeActive(root, {
    stage: "propose",
    status: "failed",
    scanStatus: "success",
    fixStatus: "succeeded",
    proposalStatus: "failed",
    issueKey: "AaFixture1",
    completedStages: ["scan", "select", "fix"],
    failure: "Quality gate ERROR does not allow a pull request.",
    attempts: { propose: 1 },
  });
  const snapshot = await loadDashboardSnapshot({
    paths: redlinePaths(root),
    stallMs: 60_000,
    refreshMs: 5_000,
  });
  assert.equal(snapshot.overview.workflowStatus, "failed");
  assert.equal(snapshot.live.stage, "failed");
  assert.match(snapshot.live.error ?? "", /Quality gate ERROR/);
  assert.equal(snapshot.overview.validationsFailed.available, true);
  if (snapshot.overview.validationsFailed.available) {
    assert.equal(snapshot.overview.validationsFailed.value, 1);
  }
});

test("dashboard treats malformed workflow state as unavailable and requiring attention", async () => {
  const root = await runtimeRoot();
  const paths = redlinePaths(root);
  await mkdir(paths.workflows, { recursive: true });
  await writeFile(activeWorkflowPath(paths.workflows), "{not-json", "utf8");
  const snapshot = await loadDashboardSnapshot({
    paths,
    stallMs: 60_000,
    refreshMs: 5_000,
  });
  assert.equal(snapshot.overview.workflowStatus, "malformed");
  assert.equal(snapshot.live.stage, "failed");
  assert.equal(snapshot.recovery.humanInterventionRequired, true);
  assert.match(snapshot.live.error ?? "", /JSON|Unexpected|not/i);
});

test("dashboard snapshot redacts secrets from workflow failures", async () => {
  const root = await runtimeRoot();
  const previous = process.env.SONAR_TOKEN;
  process.env.SONAR_TOKEN = "sonar-secret-value";
  try {
    await writeActive(root, {
      stage: "scan",
      status: "failed",
      failure: "token=sonar-secret-value",
    });
    const snapshot = await loadDashboardSnapshot({
      paths: redlinePaths(root),
      stallMs: 60_000,
      refreshMs: 5_000,
    });
    const serialized = JSON.stringify(snapshot);
    assert.equal(serialized.includes("sonar-secret-value"), false);
    assert.match(snapshot.live.error ?? "", /\[redacted\]/);
    assert.equal(snapshot.safety.secretRedaction, "Active");
  } finally {
    if (previous === undefined) {
      delete process.env.SONAR_TOKEN;
    } else {
      process.env.SONAR_TOKEN = previous;
    }
  }
});

test("dashboard displays Not run when tests never started", async () => {
  const root = await runtimeRoot();
  const paths = redlinePaths(root);
  await writeActive(root, {
    stage: "propose",
    status: "failed",
    scanStatus: "success",
    fixStatus: "failed",
    issueKey: "AaFixture1",
    completedStages: ["scan", "select", "fix"],
    failure: "Tirion exited 1. provider request failed: Google rejected request (UNAVAILABLE): high demand.",
  });
  await mkdir(paths.workflows, { recursive: true });
  await writeFile(
    join(paths.workflows, "shift-test-scan.json"),
    JSON.stringify({
      repository: "NaitikVerma6776/nightshift",
      projectKey: "NaitikVerma6776_nightshift",
      analysisId: "analysis-1",
      scannedAt: "2026-12-19T07:20:35.574Z",
      totalIssues: 1,
      countsByType: {},
      countsBySeverity: {},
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
      manualReview: [],
      scannerStatus: "success",
      eligibleForPhase2C: true,
      error: null,
    }),
    "utf8",
  );
  await writeFile(
    join(paths.workflows, "shift-test-fix.json"),
    JSON.stringify({
      started: true,
      status: "failed",
      reason: "Tirion exited 1. provider request failed: Google rejected request (UNAVAILABLE): high demand.",
      issueKey: "AaFixture1",
      branch: "redline/fix-AaFixture1",
      worktreePath: null,
      changedFiles: [],
      testPassed: null,
      toolCalls: 2,
      defaultBranchShaBefore: "abc",
      defaultBranchShaAfter: "abc",
      evidenceDir: null,
    }),
    "utf8",
  );
  const snapshot = await loadDashboardSnapshot({
    paths,
    stallMs: 60_000,
    refreshMs: 5_000,
  });
  assert.equal(snapshot.history.available, true);
  assert.equal(snapshot.history.items.length, 1);
  assert.equal(snapshot.history.items[0]?.testResult, "Not run");
  assert.notEqual(snapshot.history.items[0]?.testResult, "failed");
});

test("dashboard still reports failed when tests actually ran and failed", async () => {
  const root = await runtimeRoot();
  const paths = redlinePaths(root);
  await writeActive(root, {
    stage: "propose",
    status: "failed",
    scanStatus: "success",
    fixStatus: "failed",
    issueKey: "AaFixture1",
    completedStages: ["scan", "select", "fix"],
    failure: "Repository tests failed after the proposed fix.",
  });
  await mkdir(paths.workflows, { recursive: true });
  await writeFile(
    join(paths.workflows, "shift-test-fix.json"),
    JSON.stringify({
      started: true,
      status: "failed",
      reason: "Repository tests failed after the proposed fix.",
      issueKey: "AaFixture1",
      branch: "redline/fix-AaFixture1",
      worktreePath: null,
      changedFiles: [],
      testPassed: false,
      toolCalls: 2,
      defaultBranchShaBefore: "abc",
      defaultBranchShaAfter: "abc",
      evidenceDir: null,
    }),
    "utf8",
  );
  const snapshot = await loadDashboardSnapshot({
    paths,
    stallMs: 60_000,
    refreshMs: 5_000,
  });
  assert.equal(snapshot.history.items.some((item) => item.issueKey === "AaFixture1" && item.testResult === "failed"), true);
});

test("dashboard shows retained timeout files and does not reuse a stale fix report", async () => {
  const root = await runtimeRoot();
  const paths = redlinePaths(root);
  await writeActive(root, {
    workflowId: "shift-current",
    shiftId: "shift-current",
    stage: "select",
    status: "failed",
    scanStatus: "success",
    fixStatus: "failed",
    issueKey: "AaFixture1",
    completedStages: ["scan"],
    failure: "Tirion timed out. interrupted by termination signal (SIGTERM)",
  });
  await mkdir(paths.workflows, { recursive: true });
  await writeFile(
    join(paths.workflows, "shift-current-scan.json"),
    JSON.stringify({
      repository: "NaitikVerma6776/nightshift",
      projectKey: "NaitikVerma6776_nightshift",
      analysisId: "analysis-current",
      scannedAt: "2026-12-19T20:37:13.896Z",
      totalIssues: 1,
      countsByType: {},
      countsBySeverity: {},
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
      manualReview: [],
      scannerStatus: "success",
      eligibleForPhase2C: true,
      error: null,
    }),
    "utf8",
  );
  await writeFile(
    join(paths.workflows, "shift-old-fix.json"),
    JSON.stringify({
      started: true,
      status: "failed",
      reason: "Repository tests failed after the proposed fix.",
      issueKey: "AaFixture1",
      branch: "redline/fix-AaFixture1",
      worktreePath: null,
      changedFiles: [],
      testPassed: false,
      toolCalls: 2,
      defaultBranchShaBefore: "old",
      defaultBranchShaAfter: "old",
      evidenceDir: null,
    }),
    "utf8",
  );
  await writeFile(
    join(paths.workflows, "shift-current-fix.json"),
    JSON.stringify({
      started: true,
      status: "failed",
      reason: "Tirion timed out. interrupted by termination signal (SIGTERM)",
      issueKey: "AaFixture1",
      branch: "redline/fix-AaFixture1",
      worktreePath: "C:/tmp/worktree",
      changedFiles: ["sample.js"],
      testPassed: null,
      toolCalls: 4,
      defaultBranchShaBefore: "abc",
      defaultBranchShaAfter: "abc",
      evidenceDir: null,
    }),
    "utf8",
  );
  const snapshot = await loadDashboardSnapshot({
    paths,
    stallMs: 60_000,
    refreshMs: 5_000,
  });
  const item = snapshot.history.items.find((entry) => entry.issueKey === "AaFixture1");
  assert.deepEqual(item?.filesChanged, ["sample.js"]);
  assert.equal(item?.testResult, "Not run");
  assert.notEqual(item?.testResult, "failed");
});

test("dashboard refuses unbound stale evidence", async () => {
  const root = await runtimeRoot();
  const paths = redlinePaths(root);
  await writeActive(root, {
    workflowId: "shift-current",
    shiftId: "shift-current",
    stage: "fix",
    status: "failed",
    scanStatus: "success",
    fixStatus: "failed",
    issueKey: "AaFixture1",
    completedStages: ["scan"],
    failure: "Tirion timed out.",
  });
  await mkdir(paths.workflows, { recursive: true });
  await mkdir(paths.evidence, { recursive: true });
  await writeFile(
    join(paths.workflows, "shift-current-scan.json"),
    JSON.stringify({
      repository: "NaitikVerma6776/nightshift",
      projectKey: "NaitikVerma6776_nightshift",
      analysisId: "analysis-current",
      scannedAt: "2026-12-19T20:37:13.896Z",
      totalIssues: 1,
      countsByType: {},
      countsBySeverity: {},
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
      manualReview: [],
      scannerStatus: "success",
      eligibleForPhase2C: true,
      error: null,
    }),
    "utf8",
  );
  await writeFile(
    join(paths.evidence, "phase-2c-fix-report.json"),
    JSON.stringify({
      started: true,
      status: "failed",
      reason: "Repository tests failed after the proposed fix.",
      issueKey: "AaFixture1",
      branch: "redline/fix-AaFixture1",
      worktreePath: null,
      changedFiles: ["stale.js"],
      testPassed: false,
      toolCalls: 2,
      defaultBranchShaBefore: "old",
      defaultBranchShaAfter: "old",
      evidenceDir: null,
    }),
    "utf8",
  );
  const snapshot = await loadDashboardSnapshot({
    paths,
    stallMs: 60_000,
    refreshMs: 5_000,
  });
  const item = snapshot.history.items.find((entry) => entry.issueKey === "AaFixture1");
  assert.equal(item?.filesChanged, null);
  assert.equal(item?.testResult, "Not run");
  assert.notEqual(item?.testResult, "failed");
});

test("dashboard API is read-only and returns the persisted snapshot", async () => {
  const root = await runtimeRoot();
  await writeActive(root, {
    stage: "finished",
    status: "succeeded",
    scanStatus: "success",
    completedStages: ["scan"],
  });
  const server = await startDashboardServer({
    paths: redlinePaths(root),
    port: 0,
    refreshMs: 4_000,
    stallMs: 60_000,
  });
  try {
    const snapshotResponse = await fetch(`http://127.0.0.1:${server.port}/api/snapshot`);
    assert.equal(snapshotResponse.status, 200);
    const snapshot = (await snapshotResponse.json()) as { refreshMs: number; live: { workflowId: string } };
    assert.equal(snapshot.refreshMs, 4_000);
    assert.equal(snapshot.live.workflowId, "shift-test");

    const blocked = await fetch(`http://127.0.0.1:${server.port}/api/snapshot`, { method: "POST" });
    assert.equal(blocked.status, 405);
  } finally {
    await server.close();
  }
});
