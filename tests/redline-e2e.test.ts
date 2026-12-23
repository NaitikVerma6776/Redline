import { pushIsolatedBranch } from "../src/adapters/git.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type GitHubPullRequest,
  type GitHubPullRequestCreation,
  type GitHubWriteAccess,
} from "../src/adapters/github.js";
import { currentSha } from "../src/adapters/git.js";
import { worktreeFingerprint } from "../src/adapters/worktree-fingerprint.js";
import { runCommand } from "../src/adapters/process.js";
import type { SonarAnalysis, SonarIssue, SonarQualityGate } from "../src/adapters/sonar.js";
import { SonarClient } from "../src/adapters/sonar.js";
import { runRepositoryTests } from "../src/adapters/tests.js";
import { loadConfig, NIGHTSHIFT_SONAR_PROJECT_KEY } from "../src/config.js";
import type { TirionFixRunner } from "../src/fix/tirion-runner.js";
import { runFixEngine, type FixAttemptReport } from "../src/fix/engine.js";
import { parseTirionJsonl, summarizeToolEvidence } from "../src/fix/tools.js";
import { issueFixBranch, worktreeLocation } from "../src/fix/worktree-owner.js";
import { redlinePaths } from "../src/paths.js";
import { acquireLock, releaseLock } from "../src/workflow/lock.js";
import {
  runProposalEngine,
  type ProposalGitHub,
  type ProposalSonar,
} from "../src/propose/engine.js";
import { scanProductionProject, writeScanReport } from "../src/scan/scanner.js";
import type { ScanReport } from "../src/scan/types.js";
import { loadBoundEvidence } from "../src/fix/evidence-identity.js";

const SYNTHETIC_ISSUE_KEY = "TESTONLY-S1764-001";
const BASE_SOURCE = [
  "export function max(a, b) {",
  "  if (a > a) {",
  "    return a;",
  "  }",
  "  return b;",
  "}",
  "",
].join("\n");
const FIXED_SOURCE = BASE_SOURCE.replace("a > a", "a > b");

interface Fixture {
  readonly root: string;
  readonly repo: string;
  readonly branch: string;
  readonly worktree: string;
  readonly baseSha: string;
}

interface TestSonarOptions {
  readonly gate?: string;
  readonly revision?: string;
  readonly analysisKey?: string;
  readonly unresolved?: boolean;
  readonly changeAnalysisAfterIssues?: boolean;
  readonly olderMatchingAnalysis?: boolean;
}

function fixtureConfig() {
  return {
    ...loadConfig(),
    mode: "mock" as const,
    githubRepo: "nightshift",
    sonarHostUrl: "https://redline-fixture.invalid",
    sonarProjectKey: NIGHTSHIFT_SONAR_PROJECT_KEY,
    sonarToken: "fixture-only-sonar-token",
    githubToken: "",
    tirionPath: "test-only-fake-runner",
    tirionBuildProvider: "test-only",
    tirionBuildModel: "deterministic-fixture",
  };
}

function syntheticIssueRecord(projectKey: string): Record<string, unknown> {
  return {
    key: SYNTHETIC_ISSUE_KEY,
    rule: "javascript:S1764",
    severity: "MAJOR",
    type: "BUG",
    component: `${projectKey}:src/max.js`,
    message: "Synthetic fixture finding: correct the identical sub-expressions.",
    status: "OPEN",
    line: 2,
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

async function createFixture(workflowId: string, createManualWorktree = false): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "redline-e2e-fixture-"));
  const repo = join(root, "repo");
  await runCommand("git", ["init", "-b", "main", repo]);
  await runCommand("git", ["-C", repo, "config", "user.name", "Redline E2E Fixture"]);
  await runCommand("git", ["-C", repo, "config", "user.email", "redline-e2e@example.invalid"]);
  await runCommand("git", ["-C", repo, "config", "commit.gpgsign", "false"]);
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(join(repo, "src", "max.js"), BASE_SOURCE, "utf8");
  await writeFile(
    join(repo, "src", "max.test.js"),
    [
      "import { max } from './max.js';",
      "if (max(3, 1) !== 3) throw new Error('max(3, 1) should be 3');",
      "if (max(1, 3) !== 3) throw new Error('max(1, 3) should be 3');",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(repo, "package.json"),
    JSON.stringify(
      {
        name: "redline-e2e-fixture",
        private: true,
        type: "module",
        scripts: {
          test: "node src/max.test.js",
          "test:offline": "node src/max.test.js",
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  await runCommand("git", ["-C", repo, "add", "."]);
  const initialCommit = await runCommand("git", ["-C", repo, "commit", "-m", "Create deterministic defect fixture"]);
  assert.equal(initialCommit.exitCode, 0, initialCommit.stderr);
  await runCommand("git", ["-C", repo, "remote", "add", "origin", "."]);

  const baseSha = await currentSha(repo);
  const branch = issueFixBranch(SYNTHETIC_ISSUE_KEY);
  const worktree = join(root, "manual-worktree");
  if (createManualWorktree) {
    const added = await runCommand("git", ["-C", repo, "worktree", "add", "-b", branch, worktree, "main"]);
    assert.equal(added.exitCode, 0, added.stderr);
  }
  return { root, repo, branch, worktree, baseSha };
}

async function removeFixture(fixture: Fixture): Promise<void> {
  await rm(fixture.root, { recursive: true, force: true });
}

async function discoverSyntheticFixtureIssue(config: ReturnType<typeof fixtureConfig>): Promise<{
  readonly report: ScanReport;
  readonly requests: readonly string[];
}> {
  const requests: string[] = [];
  const client = new SonarClient(config.sonarHostUrl, config.sonarToken, async (input) => {
    const url = new URL(String(input));
    requests.push(`${url.host}${url.pathname}`);
    if (url.pathname.endsWith("/project_analyses/search")) {
      return jsonResponse({
        analyses: [{ key: "fixture-baseline-analysis", date: new Date().toISOString(), revision: "fixture-base" }],
      });
    }
    if (url.pathname.endsWith("/issues/search")) {
      return jsonResponse({ total: 1, issues: [syntheticIssueRecord(config.sonarProjectKey)] });
    }
    if (url.pathname.endsWith("/hotspots/search")) {
      return jsonResponse({ paging: { total: 0 }, hotspots: [] });
    }
    throw new Error(`Unexpected synthetic Sonar adapter endpoint: ${url.pathname}`);
  });
  return { report: await scanProductionProject(config, client), requests };
}

function fakeTirionRunner(state: { calls: number; requestPath: string | null }): TirionFixRunner {
  return async (request) => {
    state.calls += 1;
    state.requestPath = request.worktreePath;
    await writeFile(join(request.worktreePath, "src", "max.js"), FIXED_SOURCE, "utf8");

    const jsonl = [
      {
        type: "tool_call_started",
        data: {
          call_id: "fixture-read",
          name: "read_file",
          arguments: { path: "src/max.js" },
        },
      },
      {
        type: "tool_call_completed",
        data: {
          call_id: "fixture-read",
          tool_name: "read_file",
          status: "Success",
          content: { path: "src/max.js", text: BASE_SOURCE },
        },
      },
      {
        type: "tool_call_started",
        data: {
          call_id: "fixture-edit",
          name: "apply_patch",
          arguments: { operations: [{ path: "src/max.js" }] },
        },
      },
      {
        type: "tool_call_completed",
        data: {
          call_id: "fixture-edit",
          tool_name: "apply_patch",
          status: "Success",
          content: { files: [{ path: "src/max.js", changed: true }] },
        },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");
    const evidence = summarizeToolEvidence(parseTirionJsonl(jsonl));
    return {
      exitCode: 0,
      timedOut: false,
      resultToolCalls: evidence.toolCalls,
      finalText: "Deterministic test runner repaired the fixture defect.",
      evidence,
      stdoutPath: join(request.evidenceDir, "tirion-stdout.jsonl"),
      resultPath: join(request.evidenceDir, "tirion-result.json"),
      error: null,
      processId: null,
      cleanupVerified: true,
      trackedProcesses: [],
    };
  };
}

function fixtureSonar(
  worktree: string,
  options: TestSonarOptions = {},
): ProposalSonar & {
  readonly state: {
    analysisRevision: string | null;
    qualityGateAnalysisId: string | null;
    gateCalls: number;
    openIssueSearchCalls: number;
    openIssueCount: number | null;
  };
} {
  const state = {
    analysisRevision: null as string | null,
    qualityGateAnalysisId: null as string | null,
    gateCalls: 0,
    openIssueSearchCalls: 0,
    openIssueCount: null as number | null,
  };
  const unresolvedIssue: SonarIssue = {
    key: SYNTHETIC_ISSUE_KEY,
    rule: "javascript:S1764",
    severity: "MAJOR",
    type: "BUG",
    component: `${NIGHTSHIFT_SONAR_PROJECT_KEY}:src/max.js`,
    message: "Synthetic fixture finding remains unresolved.",
    status: "OPEN",
    line: 2,
  };
  return {
    state,
    async analyses(_projectKey, scope) {
      assert.ok(scope?.branch, "proposal must request an analysis for its isolated branch");
      const revision = options.revision ?? (await currentSha(worktree));
      state.analysisRevision = revision;
      const analysis: SonarAnalysis = {
        key: options.analysisKey ?? "fixture-post-fix-analysis",
        date: new Date().toISOString(),
        revision,
      };
      if (options.changeAnalysisAfterIssues && state.openIssueSearchCalls > 0) {
        return [{ ...analysis, key: "fixture-new-analysis", revision: "different-revision" }];
      }
      if (options.olderMatchingAnalysis) {
        return [{ ...analysis, key: "fixture-newer-analysis", revision: "different-revision" }, analysis];
      }
      return [analysis];
    },
    async qualityGate(_projectKey, scope) {
      state.gateCalls += 1;
      state.qualityGateAnalysisId = scope?.analysisId ?? null;
      const status = options.gate ?? "OK";
      const gate: SonarQualityGate = {
        status,
        conditions: [
          { metricKey: "new_reliability_rating", status: status === "OK" ? "OK" : "ERROR" },
          { metricKey: "new_security_rating", status: status === "OK" ? "OK" : "ERROR" },
          { metricKey: "new_duplicated_lines_density", status: status === "OK" ? "OK" : "ERROR" },
        ],
      };
      return gate;
    },
    async searchScopedOpenIssues() {
      state.openIssueSearchCalls += 1;
      const issues = options.unresolved ? [unresolvedIssue] : [];
      state.openIssueCount = issues.length;
      return { total: issues.length, issues };
    },
  };
}

function guardedGitHub(options: { readonly allowPullRequestCreation: boolean }): {
  readonly adapter: ProposalGitHub;
  readonly state: { createAttempts: number; created: number };
} {
  const state = { createAttempts: 0, created: 0 };
  const adapter: ProposalGitHub = {
    async verifyWriteAccess(): Promise<GitHubWriteAccess> {
      return { writable: true, permission: "fixture-only" };
    },
    async getCommitChecks() {
      throw new Error("The guarded fixture has no trusted commit-check source.");
    },
    async findOpenPullRequest(): Promise<GitHubPullRequest | undefined> {
      return undefined;
    },
    async createPullRequest(): Promise<GitHubPullRequestCreation> {
      state.createAttempts += 1;
      if (!options.allowPullRequestCreation) {
        throw new Error("PR creation disabled by the test-only GitHub guard.");
      }
      state.created += 1;
      throw new Error("The E2E test must never fabricate a GitHub pull request.");
    },
    async closePullRequest(): Promise<void> {
      throw new Error("The E2E test must never close a GitHub pull request.");
    },
  };
  return { adapter, state };
}

async function successfulFixReport(fixture: Fixture): Promise<FixAttemptReport> {
  return {
    started: true,
    status: "succeeded",
    reason: "Synthetic test adapter fixed the fixture and passed tests.",
    issueKey: SYNTHETIC_ISSUE_KEY,
    branch: fixture.branch,
    worktreePath: fixture.worktree,
    baseSha: fixture.baseSha,
    worktreeFingerprint: await worktreeFingerprint(fixture.worktree),
    changedFiles: ["src/max.js"],
    testPassed: true,
    toolCalls: 2,
    defaultBranchShaBefore: fixture.baseSha,
    defaultBranchShaAfter: fixture.baseSha,
    evidenceDir: null,
  };
}

async function runProposalScenario(options: {
  readonly fixed: boolean;
  readonly sonar?: TestSonarOptions;
}): Promise<{
  readonly fixture: Fixture;
  readonly report: Awaited<ReturnType<typeof runProposalEngine>>;
  readonly sonar: ReturnType<typeof fixtureSonar>;
  readonly github: ReturnType<typeof guardedGitHub>;
}> {
  const fixture = await createFixture(`proposal-${Math.random().toString(16).slice(2, 8)}`, true);
  const config = fixtureConfig();
  const scanResult = await discoverSyntheticFixtureIssue(config);
  assert.equal(scanResult.report.scannerStatus, "success");
  assert.equal(scanResult.report.issues.length, 1);
  if (options.fixed) {
    await writeFile(join(fixture.worktree, "src", "max.js"), FIXED_SOURCE, "utf8");
  }
  const paths = redlinePaths(join(fixture.root, "runtime"));
  const sonar = fixtureSonar(fixture.worktree, options.sonar);
  const github = guardedGitHub({ allowPullRequestCreation: false });
  const report = await runProposalEngine(config, paths, {
    repoPath: fixture.repo,
    defaultBranch: "main",
    scan: scanResult.report,
    fix: await successfulFixReport(fixture),
    github: github.adapter,
    sonar,
    publishBranch: (worktreePath, branch) => pushIsolatedBranch({ worktreePath, branch, defaultBranch: "main" }),
    pollAttempts: 2,
    pollIntervalMs: 0,
    pollTimeoutMs: 50,
    sleep: async () => undefined,
    mocked: true,
  });
  return { fixture, report, sonar, github };
}

test("test-only end-to-end fixture discovers, fixes, validates exact revision, and blocks PR creation", async () => {
  const workflowId = `fixture-e2e-${Date.now()}`;
  const fixture = await createFixture(workflowId);
  try {
    const config = fixtureConfig();
    const discovered = await discoverSyntheticFixtureIssue(config);

    assert.equal(discovered.report.scannerStatus, "success");
    assert.equal(discovered.report.projectKey, NIGHTSHIFT_SONAR_PROJECT_KEY);
    assert.equal(discovered.report.analysisId, "fixture-baseline-analysis");
    assert.equal(discovered.report.totalIssues, 1);
    assert.equal(discovered.report.eligibleForPhase2C, true);
    assert.equal(discovered.report.issues[0]?.key, SYNTHETIC_ISSUE_KEY);
    assert.equal(discovered.report.issues[0]?.rule, "javascript:S1764");
    assert.match(discovered.report.issues[0]?.message ?? "", /^Synthetic fixture finding:/);
    assert.equal(discovered.requests.length, 3);
    assert.ok(discovered.requests.every((request) => request.startsWith("redline-fixture.invalid/")));

    const paths = redlinePaths(join(fixture.root, "runtime"));
    await acquireLock(paths.locks, `issue-${SYNTHETIC_ISSUE_KEY}`, workflowId);
    const scanPath = await writeScanReport(paths, discovered.report);
    const savedScan = JSON.parse(await readFile(scanPath, "utf8")) as ScanReport;
    assert.equal(savedScan.issues[0]?.key, SYNTHETIC_ISSUE_KEY);
    assert.match(savedScan.issues[0]?.message ?? "", /^Synthetic fixture finding:/);

    const fakeTirionState = { calls: 0, requestPath: null as string | null };
    const fix = await runFixEngine(config, paths, discovered.report, {
      repoPath: fixture.repo,
      defaultBranch: "main",
      startPoint: "main",
      worktreeRoot: join(fixture.root, "worktrees"),
      workflowId,
      runner: fakeTirionRunner(fakeTirionState),
    });

    assert.equal(fakeTirionState.calls, 1, JSON.stringify(fix));
    assert.equal(fakeTirionState.requestPath, fix.worktreePath);
    assert.equal(fix.status, "succeeded");
    assert.equal(fix.issueKey, SYNTHETIC_ISSUE_KEY);
    assert.equal(fix.testPassed, true);
    assert.deepEqual(fix.changedFiles, ["src/max.js"]);
    assert.equal(await currentSha(fixture.repo), fixture.baseSha);
    assert.ok(fix.worktreePath);
    assert.notEqual(fix.branch, "main");
    const registeredWorktrees = await runCommand("git", ["-C", fixture.repo, "worktree", "list", "--porcelain"]);
    assert.ok(
      registeredWorktrees.stdout
        .replace(/\\/g, "/")
        .toLowerCase()
        .includes(fix.worktreePath.replace(/\\/g, "/").toLowerCase()),
    );
    assert.match(await readFile(join(fix.worktreePath, "src", "max.js"), "utf8"), /a > b/);

    const evidenceFiles = [
      "identity.json",
      "tool-events.json",
      "process-tree.json",
      "relevant-test-output.txt",
      "test-output.txt",
      "fix-report.json",
    ];
    for (const file of evidenceFiles) {
      await readFile(join(fix.evidenceDir ?? "", file), "utf8");
    }
    const fixEvidenceReport = JSON.parse(
      await readFile(join(fix.evidenceDir ?? "", "fix-report.json"), "utf8"),
    ) as FixAttemptReport;
    assert.equal(fixEvidenceReport.status, "succeeded");

    const identity = await loadBoundEvidence(fix.evidenceDir ?? "", {
      workflowId,
      issueKey: SYNTHETIC_ISSUE_KEY,
      worktreePath: fix.worktreePath ?? "",
      attemptId: fix.attemptId ?? "",
      baseSha: fix.baseSha ?? "",
      repoPath: fixture.repo,
    });
    assert.equal(identity.investigatedBeforeEdit, true);
    assert.equal(identity.readCalls, 1);
    assert.equal(identity.editCalls, 1);
    assert.equal(await runRepositoryTests(fix.worktreePath ?? "").then((result) => result.passed), true);

    const sonar = fixtureSonar(fix.worktreePath ?? "");
    const github = guardedGitHub({ allowPullRequestCreation: false });
    const proposal = await runProposalEngine(config, paths, {
      repoPath: fixture.repo,
      defaultBranch: "main",
      scan: discovered.report,
      fix,
      github: github.adapter,
      sonar,
      publishBranch: async (worktreePath, branch) => {
        assert.equal(worktreePath, fix.worktreePath);
        assert.equal(branch, fix.branch);
        await pushIsolatedBranch({ worktreePath, branch, defaultBranch: "main" });
      },
      pollAttempts: 2,
      pollIntervalMs: 0,
      pollTimeoutMs: 50,
      sleep: async () => undefined,
      mocked: true,
    });
    const fixCommit = await currentSha(fix.worktreePath ?? "");

    assert.equal(proposal.status, "failed");
    assert.match(proposal.reason, /PR creation disabled by the test-only GitHub guard/);
    assert.equal(proposal.commitSha, fixCommit);
    assert.equal(sonar.state.analysisRevision, fixCommit);
    assert.equal(proposal.analysisId, "fixture-post-fix-analysis");
    assert.equal(sonar.state.qualityGateAnalysisId, proposal.analysisId);
    assert.equal(proposal.qualityGate, "OK");
    assert.equal(sonar.state.openIssueSearchCalls, 1);
    assert.equal(sonar.state.openIssueCount, 0);
    assert.equal(proposal.testsPassed, true);
    assert.equal(proposal.pullRequestCreated, false);
    assert.equal(proposal.pullRequestUrl, null);
    assert.equal(github.state.createAttempts, 1);
    assert.equal(github.state.created, 0);
    assert.equal(await currentSha(fixture.repo), fixture.baseSha);
    const proposalEvidence = JSON.parse(
      await readFile(join(paths.evidence, "phase-2d-proposal-report.json"), "utf8"),
    ) as Awaited<ReturnType<typeof runProposalEngine>>;
    assert.equal(proposalEvidence.pullRequestCreated, false);
    assert.equal(proposalEvidence.pullRequestUrl, null);
    await releaseLock(paths.locks, `issue-${SYNTHETIC_ISSUE_KEY}`, workflowId);
  } finally {
    await removeFixture(fixture);
  }
});

test("failing fixture tests prevent proposal and PR creation", async () => {
  const fixture = await createFixture("failure-tests", true);
  try {
    const config = fixtureConfig();
    const scan = (await discoverSyntheticFixtureIssue(config)).report;
    const paths = redlinePaths(join(fixture.root, "runtime"));
    const github = guardedGitHub({ allowPullRequestCreation: false });
    const report = await runProposalEngine(config, paths, {
      repoPath: fixture.repo,
      defaultBranch: "main",
      scan,
      fix: await successfulFixReport(fixture),
      github: github.adapter,
      sonar: fixtureSonar(fixture.worktree),
      publishBranch: (worktreePath, branch) => pushIsolatedBranch({ worktreePath, branch, defaultBranch: "main" }),
      mocked: true,
    });

    assert.equal(report.status, "failed");
    assert.match(report.reason, /Repository tests failed before proposal/);
    assert.equal(report.testsPassed, false);
    assert.equal(github.state.createAttempts, 0);
    assert.equal(await currentSha(fixture.repo), fixture.baseSha);
  } finally {
    await removeFixture(fixture);
  }
});

test("failed fixture quality gate prevents proposal and PR creation", async () => {
  const fixture = await createFixture("failure-gate", true);
  try {
    const config = fixtureConfig();
    const scan = (await discoverSyntheticFixtureIssue(config)).report;
    await writeFile(join(fixture.worktree, "src", "max.js"), FIXED_SOURCE, "utf8");
    const paths = redlinePaths(join(fixture.root, "runtime"));
    const sonar = fixtureSonar(fixture.worktree, { gate: "ERROR" });
    const github = guardedGitHub({ allowPullRequestCreation: false });
    const report = await runProposalEngine(config, paths, {
      repoPath: fixture.repo,
      defaultBranch: "main",
      scan,
      fix: await successfulFixReport(fixture),
      github: github.adapter,
      sonar,
      publishBranch: (worktreePath, branch) => pushIsolatedBranch({ worktreePath, branch, defaultBranch: "main" }),
      mocked: true,
    });

    assert.equal(report.status, "failed");
    assert.match(report.reason, /Quality gate ERROR/);
    assert.equal(report.qualityGate, "ERROR");
    assert.equal(github.state.createAttempts, 0);
  } finally {
    await removeFixture(fixture);
  }
});

test("mismatched fixture analysis revision is rejected before gate or PR creation", async () => {
  const fixture = await createFixture("failure-revision", true);
  try {
    const config = fixtureConfig();
    const scan = (await discoverSyntheticFixtureIssue(config)).report;
    await writeFile(join(fixture.worktree, "src", "max.js"), FIXED_SOURCE, "utf8");
    const paths = redlinePaths(join(fixture.root, "runtime"));
    const sonar = fixtureSonar(fixture.worktree, { revision: "0000000000000000000000000000000000000000" });
    const github = guardedGitHub({ allowPullRequestCreation: false });
    const report = await runProposalEngine(config, paths, {
      repoPath: fixture.repo,
      defaultBranch: "main",
      scan,
      fix: await successfulFixReport(fixture),
      github: github.adapter,
      sonar,
      publishBranch: (worktreePath, branch) => pushIsolatedBranch({ worktreePath, branch, defaultBranch: "main" }),
      pollAttempts: 2,
      pollIntervalMs: 0,
      pollTimeoutMs: 50,
      sleep: async () => undefined,
      mocked: true,
    });

    assert.equal(report.status, "failed");
    assert.match(report.reason, /SonarQube analysis timed out/);
    assert.notEqual(sonar.state.analysisRevision, await currentSha(fixture.worktree));
    assert.equal(sonar.state.gateCalls, 0);
    assert.equal(github.state.createAttempts, 0);
  } finally {
    await removeFixture(fixture);
  }
});

test("missing fixture analysis key is rejected before gate or PR creation", async () => {
  const fixture = await createFixture("failure-missing-analysis-key", true);
  try {
    const config = fixtureConfig();
    const scan = (await discoverSyntheticFixtureIssue(config)).report;
    await writeFile(join(fixture.worktree, "src", "max.js"), FIXED_SOURCE, "utf8");
    const paths = redlinePaths(join(fixture.root, "runtime"));
    const sonar = fixtureSonar(fixture.worktree, { analysisKey: "" });
    const github = guardedGitHub({ allowPullRequestCreation: false });
    const report = await runProposalEngine(config, paths, {
      repoPath: fixture.repo,
      defaultBranch: "main",
      scan,
      fix: await successfulFixReport(fixture),
      github: github.adapter,
      sonar,
      publishBranch: (worktreePath, branch) => pushIsolatedBranch({ worktreePath, branch, defaultBranch: "main" }),
      pollAttempts: 2,
      pollIntervalMs: 0,
      pollTimeoutMs: 50,
      sleep: async () => undefined,
      mocked: true,
    });

    assert.equal(report.status, "failed");
    assert.match(report.reason, /post-fix analysis is missing an analysis ID/);
    assert.equal(sonar.state.gateCalls, 0);
    assert.equal(github.state.createAttempts, 0);
  } finally {
    await removeFixture(fixture);
  }
});

test("unresolved synthetic issue prevents proposal and PR creation", async () => {
  const fixture = await createFixture("failure-unresolved", true);
  try {
    const config = fixtureConfig();
    const scan = (await discoverSyntheticFixtureIssue(config)).report;
    await writeFile(join(fixture.worktree, "src", "max.js"), FIXED_SOURCE, "utf8");
    const paths = redlinePaths(join(fixture.root, "runtime"));
    const github = guardedGitHub({ allowPullRequestCreation: false });
    const sonar = fixtureSonar(fixture.worktree, { unresolved: true });
    const report = await runProposalEngine(config, paths, {
      repoPath: fixture.repo,
      defaultBranch: "main",
      scan,
      fix: await successfulFixReport(fixture),
      github: github.adapter,
      sonar,
      publishBranch: (worktreePath, branch) => pushIsolatedBranch({ worktreePath, branch, defaultBranch: "main" }),
      mocked: true,
    });

    assert.equal(report.status, "failed");
    assert.match(report.reason, /original SonarQube issue is still open/);
    assert.equal(sonar.state.openIssueSearchCalls, 1);
    assert.equal(github.state.createAttempts, 0);
  } finally {
    await removeFixture(fixture);
  }
});

test("invalid worktree ownership record rejects the fix before invoking the runner", async () => {
  const fixture = await createFixture("invalid-owner");
  try {
    const config = fixtureConfig();
    const scan = (await discoverSyntheticFixtureIssue(config)).report;
    const paths = redlinePaths(join(fixture.root, "runtime"));
    const workflowId = "invalid-owner-record";
    await acquireLock(paths.locks, `issue-${SYNTHETIC_ISSUE_KEY}`, workflowId);
    const worktreeRoot = join(fixture.root, "owned-worktrees");
    const location = worktreeLocation(worktreeRoot, workflowId, SYNTHETIC_ISSUE_KEY);
    await mkdir(location.worktreePath, { recursive: true });
    await writeFile(location.ownerPath, JSON.stringify({ workflowId: "different-owner" }), "utf8");

    let runnerCalls = 0;
    const report = await runFixEngine(config, paths, scan, {
      repoPath: fixture.repo,
      defaultBranch: "main",
      startPoint: "main",
      worktreeRoot,
      workflowId,
      runner: async () => {
        runnerCalls += 1;
        throw new Error("The fake runner must not be invoked for an invalid owner record.");
      },
    });

    assert.equal(report.status, "failed");
    assert.match(report.reason, /unexpected or unowned worktree/);
    assert.equal(runnerCalls, 0);
    assert.equal(await currentSha(fixture.repo), fixture.baseSha);
    await releaseLock(paths.locks, `issue-${SYNTHETIC_ISSUE_KEY}`, workflowId);
  } finally {
    await removeFixture(fixture);
  }
});

for (const scenario of [
  { name: "stale historical analysis", sonar: { olderMatchingAnalysis: true }, reason: /analysis timed out/ },
  { name: "analysis changes during issue retrieval", sonar: { changeAnalysisAfterIssues: true }, reason: /latest SonarQube branch analysis changed/ },
  { name: "unknown quality gate", sonar: { gate: "UNKNOWN" }, reason: /Quality gate UNKNOWN/ },
]) {
  test(`${scenario.name} blocks PR creation`, async () => {
    const fixture = await createFixture("validation-regression", true);
    try {
      const config = fixtureConfig();
      const scan = (await discoverSyntheticFixtureIssue(config)).report;
      await writeFile(join(fixture.worktree, "src", "max.js"), FIXED_SOURCE, "utf8");
      const sonar = fixtureSonar(fixture.worktree, scenario.sonar);
      const github = guardedGitHub({ allowPullRequestCreation: false });
      const report = await runProposalEngine(config, redlinePaths(join(fixture.root, "runtime")), {
        repoPath: fixture.repo, defaultBranch: "main", scan, fix: await successfulFixReport(fixture),
        github: github.adapter, sonar, mocked: true, pollAttempts: 2, pollIntervalMs: 0,
        pollTimeoutMs: 15_000, sleep: async () => undefined,
        publishBranch: (worktreePath, branch) => pushIsolatedBranch({ worktreePath, branch, defaultBranch: "main" }),
      });
      assert.equal(report.status, "failed");
      assert.match(report.reason, scenario.reason);
      assert.equal(github.state.createAttempts, 0);
    } finally {
      await removeFixture(fixture);
    }
  });
}

test("remote fix branch movement during PR lookup blocks creation", async () => {
  const fixture = await createFixture("validation-branch-movement", true);
  try {
    const config = fixtureConfig();
    const scan = (await discoverSyntheticFixtureIssue(config)).report;
    await writeFile(join(fixture.worktree, "src", "max.js"), FIXED_SOURCE, "utf8");
    const github = guardedGitHub({ allowPullRequestCreation: false });
    const adapter: ProposalGitHub = {
      ...github.adapter,
      async findOpenPullRequest() {
        const moved = await runCommand("git", ["-C", fixture.repo, "update-ref", `refs/heads/${fixture.branch}`, fixture.baseSha]);
        assert.equal(moved.exitCode, 0, moved.stderr);
        return undefined;
      },
    };
    const report = await runProposalEngine(config, redlinePaths(join(fixture.root, "runtime")), {
      repoPath: fixture.repo, defaultBranch: "main", scan, fix: await successfulFixReport(fixture),
      github: adapter, sonar: fixtureSonar(fixture.worktree), mocked: true,
      publishBranch: (worktreePath, branch) => pushIsolatedBranch({ worktreePath, branch, defaultBranch: "main" }),
    });
    assert.equal(report.status, "failed");
    assert.match(report.reason, /published fix branch no longer matches/);
    assert.equal(github.state.createAttempts, 0);
  } finally {
    await removeFixture(fixture);
  }
});
