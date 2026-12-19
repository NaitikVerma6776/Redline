import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createIsolatedWorktree, currentSha } from "../src/adapters/git.js";
import { GitHubClient } from "../src/adapters/github.js";
import { runCommand } from "../src/adapters/process.js";
import type { GitHubPullRequest, GitHubWriteAccess } from "../src/adapters/github.js";
import type { SonarAnalysis, SonarIssue, SonarQualityGate } from "../src/adapters/sonar.js";
import { loadConfig, loadDotEnv, loadWindowsUserSecrets } from "../src/config.js";
import type { FixAttemptReport } from "../src/fix/engine.js";
import { redlinePaths } from "../src/paths.js";
import { runProposalEngine, type ProposalGitHub, type ProposalSonar } from "../src/propose/engine.js";
import { scanProductionProject, writeScanReport } from "../src/scan/scanner.js";
import { SonarClient } from "../src/adapters/sonar.js";
import type { ScanReport, ScannedIssue } from "../src/scan/types.js";

function issue(overrides: Partial<ScannedIssue> = {}): ScannedIssue {
  return {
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
    ...overrides,
  };
}

function scan(issues: ScannedIssue[]): ScanReport {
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

async function createFixtureRepo(fixed: boolean): Promise<{ repo: string; worktree: string; branch: string }> {
  const root = await mkdtemp(join(tmpdir(), "redline-propose-"));
  const repo = join(root, "repo");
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
  const branch = "redline/fix-AaFixture1";
  const worktree = join(root, "worktree");
  await createIsolatedWorktree({
    repo,
    worktreePath: worktree,
    branch,
    startPoint: "main",
    defaultBranch: "main",
  });
  if (fixed) {
    await writeFile(
      join(worktree, "sample.js"),
      "export function max(a, b) {\n  if (a > b) {\n    return a;\n  }\n  return b;\n}\n",
      "utf8",
    );
  }
  return { repo, worktree, branch };
}

function fixReport(worktree: string, branch: string, sha: string): FixAttemptReport {
  return {
    started: true,
    status: "succeeded",
    reason: "Tirion investigated, edited files with tool calls, and tests passed.",
    issueKey: "AaFixture1",
    branch,
    worktreePath: worktree,
    changedFiles: ["sample.js"],
    testPassed: true,
    toolCalls: 3,
    defaultBranchShaBefore: sha,
    defaultBranchShaAfter: sha,
    evidenceDir: null,
  };
}

function sonarIssue(overrides: Partial<SonarIssue> = {}): SonarIssue {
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

function fakeSonar(options: {
  readonly gate?: string;
  readonly issues?: SonarIssue[];
  readonly timeout?: boolean;
  readonly revision?: string;
}): ProposalSonar {
  return {
    async analyses() {
      if (options.timeout) {
        return [];
      }
      const analysis: SonarAnalysis = {
        key: "analysis-branch-1",
        date: "2026-12-19T00:00:00+0000",
        ...(options.revision ? { revision: options.revision } : {}),
      };
      return [analysis];
    },
    async qualityGate() {
      const gate: SonarQualityGate = { status: options.gate ?? "OK", conditions: [] };
      return gate;
    },
    async searchScopedOpenIssues() {
      const issues = options.issues ?? [];
      return { total: issues.length, issues };
    },
  };
}

function fakeGitHub(options: {
  readonly writable?: boolean;
  readonly existing?: GitHubPullRequest;
  readonly failCreate?: boolean;
}): ProposalGitHub & { created: number } {
  const state = { created: 0 };
  return {
    get created() {
      return state.created;
    },
    async verifyWriteAccess(): Promise<GitHubWriteAccess> {
      return { writable: options.writable !== false, permission: options.writable === false ? "read" : "push" };
    },
    async findOpenPullRequest() {
      return options.existing;
    },
    async createPullRequest(request) {
      if (options.failCreate) {
        throw new Error("GitHub write failed.");
      }
      state.created += 1;
      return {
        number: 7,
        state: "open",
        merged: false,
        htmlUrl: "https://github.com/NaitikVerma6776/nightshift/pull/7",
        headRef: request.head,
        baseRef: request.base,
      };
    },
  };
}

async function propose(options: {
  readonly fixed?: boolean;
  readonly sonar?: ProposalSonar;
  readonly github?: ProposalGitHub;
  readonly scanReport?: ScanReport;
  readonly fix?: FixAttemptReport;
}) {
  const fixture = await createFixtureRepo(options.fixed !== false);
  const before = await currentSha(fixture.repo);
  const paths = redlinePaths(await mkdtemp(join(tmpdir(), "redline-propose-runtime-")));
  const report = await runProposalEngine(loadConfig(), paths, {
    repoPath: fixture.repo,
    defaultBranch: "main",
    scan: options.scanReport ?? scan([issue()]),
    fix: options.fix ?? fixReport(fixture.worktree, fixture.branch, before),
    sonar: options.sonar ?? fakeSonar({ issues: [] }),
    github: options.github ?? fakeGitHub({}),
    publishBranch: async () => undefined,
    pollAttempts: 2,
    pollIntervalMs: 1,
    pollTimeoutMs: 50,
    sleep: async () => undefined,
    mocked: true,
  });
  return { fixture, before, report, paths };
}

test("zero eligible issues creates no branch, fix, or pull request", async () => {
  const repo = await mkdtemp(join(tmpdir(), "redline-propose-empty-"));
  await runCommand("git", ["init", "-b", "main", repo]);
  await runCommand("git", ["-C", repo, "config", "user.name", "Redline Test"]);
  await runCommand("git", ["-C", repo, "config", "user.email", "redline-test@example.com"]);
  await runCommand("git", ["-C", repo, "config", "commit.gpgsign", "false"]);
  await writeFile(join(repo, "README.md"), "empty\n", "utf8");
  await runCommand("git", ["-C", repo, "add", "."]);
  await runCommand("git", ["-C", repo, "commit", "-m", "fixture"]);
  const before = await currentSha(repo);
  const github = fakeGitHub({});
  const report = await runProposalEngine(loadConfig(), redlinePaths(await mkdtemp(join(tmpdir(), "redline-propose-runtime-"))), {
    repoPath: repo,
    defaultBranch: "main",
    scan: scan([]),
    fix: {
      started: false,
      status: "no_eligible_issue",
      reason: "No autonomous fix was started.",
      issueKey: null,
      branch: null,
      worktreePath: null,
      changedFiles: [],
      testPassed: null,
      toolCalls: 0,
      defaultBranchShaBefore: before,
      defaultBranchShaAfter: before,
      evidenceDir: null,
    },
    github,
    sonar: fakeSonar({}),
    mocked: true,
  });
  assert.equal(report.status, "no_eligible_issue");
  assert.equal(report.started, false);
  assert.equal(report.pullRequestCreated, false);
  assert.equal(report.pullRequestUrl, null);
  assert.equal(report.branch, null);
  assert.equal(github.created, 0);
  assert.equal(await currentSha(repo), before);
});

test("successful validation creates one unmerged pull request", async () => {
  const github = fakeGitHub({});
  const { report, fixture, before } = await propose({ github });
  assert.equal(report.status, "succeeded");
  assert.equal(report.issueKey, "AaFixture1");
  assert.equal(report.qualityGate, "OK");
  assert.equal(report.issueResolved, true);
  assert.equal(report.analysisId, "analysis-branch-1");
  assert.equal(report.pullRequestCreated, true);
  assert.equal(report.pullRequestUrl, "https://github.com/NaitikVerma6776/nightshift/pull/7");
  assert.equal(github.created, 1);
  assert.equal(await currentSha(fixture.repo), before);
  assert.ok(report.commitSha);
});

test("failed tests block pull request creation", async () => {
  const github = fakeGitHub({});
  const { report } = await propose({ fixed: false, github });
  assert.equal(report.status, "failed");
  assert.match(report.reason, /tests failed/);
  assert.equal(report.pullRequestCreated, false);
  assert.equal(github.created, 0);
});

test("failed quality gate blocks pull request creation", async () => {
  const github = fakeGitHub({});
  const { report } = await propose({ github, sonar: fakeSonar({ gate: "ERROR", issues: [] }) });
  assert.equal(report.status, "failed");
  assert.match(report.reason, /Quality gate ERROR/);
  assert.equal(github.created, 0);
});

test("unresolved original issue blocks pull request creation", async () => {
  const github = fakeGitHub({});
  const { report } = await propose({ github, sonar: fakeSonar({ issues: [sonarIssue()] }) });
  assert.equal(report.status, "failed");
  assert.match(report.reason, /still open/);
  assert.equal(github.created, 0);
});

test("a newly introduced blocking issue blocks pull request creation", async () => {
  const github = fakeGitHub({});
  const { report } = await propose({
    github,
    sonar: fakeSonar({
      issues: [sonarIssue({ key: "AaNewBlocker", severity: "BLOCKER", rule: "javascript:S9999" })],
    }),
  });
  assert.equal(report.status, "failed");
  assert.match(report.reason, /blocking or critical/);
  assert.equal(github.created, 0);
});

test("SonarQube timeout blocks pull request creation", async () => {
  const github = fakeGitHub({});
  const { report } = await propose({ github, sonar: fakeSonar({ timeout: true }) });
  assert.equal(report.status, "failed");
  assert.match(report.reason, /timed out/);
  assert.equal(github.created, 0);
});

test("GitHub write failure blocks pull request creation", async () => {
  const github = fakeGitHub({ writable: false });
  const { report } = await propose({ github });
  assert.equal(report.status, "failed");
  assert.match(report.reason, /GitHub write access/);
  assert.equal(github.created, 0);
});

test("an existing pull request is reused and not created twice", async () => {
  const existing: GitHubPullRequest = {
    number: 3,
    state: "open",
    merged: false,
    htmlUrl: "https://github.com/NaitikVerma6776/nightshift/pull/3",
    headRef: "redline/fix-AaFixture1",
    baseRef: "main",
  };
  const github = fakeGitHub({ existing });
  const { report } = await propose({ github });
  assert.equal(report.status, "succeeded");
  assert.equal(report.pullRequestCreated, false);
  assert.equal(report.pullRequestUrl, existing.htmlUrl);
  assert.equal(github.created, 0);
});

test("live GitHub write access can be verified without creating a pull request", async () => {
  await loadDotEnv(process.cwd());
  await loadWindowsUserSecrets();
  const config = loadConfig();
  const github = new GitHubClient(config.githubToken);
  const access = await github.verifyWriteAccess(config.githubOwner, config.githubRepo);
  const pulls = await github.listOpenPullRequests(config.githubOwner, config.githubRepo);
  assert.equal(typeof access.writable, "boolean");
  assert.equal(JSON.stringify(access).includes(config.githubToken) && config.githubToken.length > 0, false);
  assert.equal(pulls.every((pull) => pull.merged === false), true);
});

test("live production propose path is a no-op when no eligible issue exists", async () => {
  await loadDotEnv(process.cwd());
  await loadWindowsUserSecrets();
  const config = loadConfig();
  const client = new SonarClient(config.sonarHostUrl, config.sonarToken);
  const scanReport = await scanProductionProject(config, client);
  await writeScanReport(redlinePaths(process.cwd()), scanReport);
  assert.equal(scanReport.scannerStatus, "success");
  if (scanReport.eligibleForPhase2C) {
    return;
  }
  const before = await currentSha(process.cwd());
  const report = await runProposalEngine(config, redlinePaths(process.cwd()), {
    repoPath: process.cwd(),
    defaultBranch: "main",
    scan: scanReport,
    fix: {
      started: false,
      status: "no_eligible_issue",
      reason: "No autonomous fix was started.",
      issueKey: null,
      branch: null,
      worktreePath: null,
      changedFiles: [],
      testPassed: null,
      toolCalls: 0,
      defaultBranchShaBefore: before,
      defaultBranchShaAfter: before,
      evidenceDir: null,
    },
  });
  assert.equal(report.status, "no_eligible_issue");
  assert.equal(report.pullRequestCreated, false);
  assert.equal(report.branch, null);
  assert.equal(await currentSha(process.cwd()), before);
});
