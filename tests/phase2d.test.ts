import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createIsolatedWorktree, currentSha, pushIsolatedBranch } from "../src/adapters/git.js";
import { worktreeFingerprint } from "../src/adapters/worktree-fingerprint.js";
import { assertNotMergeRequest, GitHubClient } from "../src/adapters/github.js";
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
    JSON.stringify({
      name: "fixture",
      type: "module",
      scripts: {
        test: "node sample.test.js",
        "test:offline": "node sample.test.js",
      },
    }, null, 2),
    "utf8",
  );
  await runCommand("git", ["-C", repo, "add", "."]);
  const commit = await runCommand("git", ["-C", repo, "commit", "-m", "fixture"]);
  assert.equal(commit.exitCode, 0, commit.stderr);
  const remote = join(root, "remote.git");
  const initRemote = await runCommand("git", ["init", "--bare", "-b", "main", remote]);
  assert.equal(initRemote.exitCode, 0, initRemote.stderr);
  const addRemote = await runCommand("git", ["-C", repo, "remote", "add", "origin", remote]);
  assert.equal(addRemote.exitCode, 0, addRemote.stderr);
  const publishMain = await runCommand("git", ["-C", repo, "push", "origin", "main"]);
  assert.equal(publishMain.exitCode, 0, publishMain.stderr);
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

async function fixReport(worktree: string, branch: string, sha: string): Promise<FixAttemptReport> {
  return {
    started: true,
    status: "succeeded",
    reason: "Tirion investigated, edited files with tool calls, and tests passed.",
    issueKey: "AaFixture1",
    branch,
    worktreePath: worktree,
    baseSha: sha,
    worktreeFingerprint: await worktreeFingerprint(worktree),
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
  readonly resolveRevision?: () => Promise<string>;
}): ProposalSonar {
  return {
    async analyses() {
      if (options.timeout) {
        return [];
      }
      const revision = options.revision ?? (options.resolveRevision ? await options.resolveRevision() : undefined);
      const analysis: SonarAnalysis = {
        key: "analysis-branch-1",
        date: "2026-12-19T00:00:00+0000",
        ...(revision ? { revision } : {}),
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
  readonly existingOnCreate?: GitHubPullRequest;
  readonly failCreate?: boolean;
  readonly failClose?: boolean;
}): ProposalGitHub & { created: number; closeAttempts: number; closed: number; createdPullRequestOpen: boolean } {
  const state = { created: 0, closeAttempts: 0, closed: 0, createdPullRequestOpen: false };
  return {
    get created() {
      return state.created;
    },
    get closeAttempts() {
      return state.closeAttempts;
    },
    get closed() {
      return state.closed;
    },
    get createdPullRequestOpen() {
      return state.createdPullRequestOpen;
    },
    async verifyWriteAccess(): Promise<GitHubWriteAccess> {
      return { writable: options.writable !== false, permission: options.writable === false ? "read" : "push" };
    },
    async getCommitChecks() {
      throw new Error("The guarded fixture has no trusted commit-check source.");
    },
    async findOpenPullRequest() {
      return options.existing;
    },
    async createPullRequest(request) {
      if (options.failCreate) {
        throw new Error("GitHub write failed.");
      }
      if (options.existingOnCreate) {
        return { pullRequest: options.existingOnCreate, created: false };
      }
      state.created += 1;
      state.createdPullRequestOpen = true;
      return {
        pullRequest: {
          number: 7,
          state: "open",
          merged: false,
          htmlUrl: "https://github.com/NaitikVerma6776/nightshift/pull/7",
          headRef: request.head,
          headSha: "fixture",
          baseRef: request.base,
        },
        created: true,
      };
    },
    async closePullRequest(_owner, _repo, number) {
      state.closeAttempts += 1;
      if (options.failClose) {
        throw new Error("GitHub close failed.");
      }
      assert.equal(number, 7);
      state.closed += 1;
      state.createdPullRequestOpen = false;
    },
  };
}

async function propose(options: {
  readonly fixed?: boolean;
  readonly sonar?: ProposalSonar;
  readonly github?: ProposalGitHub;
  readonly scanReport?: ScanReport;
  readonly fix?: FixAttemptReport;
  readonly publishBranch?: (worktreePath: string, branch: string) => Promise<void>;
  readonly readRemoteDefaultBranch?: () => Promise<{ readonly branch: string; readonly sha: string }>;
  readonly verifyRemoteDefaultBranch?: (expected: { readonly branch: string; readonly sha: string }) => Promise<{ readonly branch: string; readonly sha: string }>;
}) {
  const fixture = await createFixtureRepo(options.fixed !== false);
  const before = await currentSha(fixture.repo);
  const paths = redlinePaths(await mkdtemp(join(tmpdir(), "redline-propose-runtime-")));
  const sonarImpl = options.sonar ?? fakeSonar({ issues: [] });
  const sonar: ProposalSonar = {
    async analyses(projectKey, scoped) {
      const analyses = await sonarImpl.analyses(projectKey, scoped);
      if (analyses.some((analysis) => analysis.revision)) {
        return analyses;
      }
      const revision = await currentSha(fixture.worktree);
      return analyses.map((analysis) => ({ ...analysis, revision }));
    },
    qualityGate: (projectKey, scoped) => sonarImpl.qualityGate(projectKey, scoped),
    searchScopedOpenIssues: (projectKey, scoped) => sonarImpl.searchScopedOpenIssues(projectKey, scoped),
  };
  const github = options.github ?? fakeGitHub({});
  const bindHead = async (pull: GitHubPullRequest): Promise<GitHubPullRequest> =>
    pull.headSha === "fixture" ? { ...pull, headSha: await currentSha(fixture.worktree) } : pull;
  const report = await runProposalEngine(loadConfig(), paths, {
    repoPath: fixture.repo,
    defaultBranch: "main",
    scan: options.scanReport ?? scan([issue()]),
    fix: options.fix ?? await fixReport(fixture.worktree, fixture.branch, before),
    sonar,
    github: {
      verifyWriteAccess: (...args) => github.verifyWriteAccess(...args),
      getCommitChecks: (...args) => github.getCommitChecks(...args),
      async findOpenPullRequest(...args) {
        const pull = await github.findOpenPullRequest(...args);
        return pull ? bindHead(pull) : undefined;
      },
      async createPullRequest(request) {
        const result = await github.createPullRequest(request);
        return { ...result, pullRequest: await bindHead(result.pullRequest) };
      },
      closePullRequest: (...args) => github.closePullRequest(...args),
    },
    publishBranch: options.publishBranch ?? ((worktreePath, branch) => pushIsolatedBranch({ worktreePath, branch, defaultBranch: "main" })),
    pollAttempts: 2,
    pollIntervalMs: 1,
    pollTimeoutMs: 50,
    sleep: async () => undefined,
    mocked: true,
    ...(options.readRemoteDefaultBranch ? { readRemoteDefaultBranch: options.readRemoteDefaultBranch } : {}),
    ...(options.verifyRemoteDefaultBranch ? { verifyRemoteDefaultBranch: options.verifyRemoteDefaultBranch } : {}),
  });
  return { fixture, before, report, paths };
}

test("a missing published branch blocks PR creation", async () => {
  const github = fakeGitHub({});
  const { report } = await propose({ github, publishBranch: async () => undefined });
  assert.equal(report.status, "failed");
  assert.match(report.reason, /published fix branch/);
  assert.equal(github.created, 0);
});

test("a PR with a different head SHA is rejected without closing an existing PR", async () => {
  const github = fakeGitHub({
    existing: {
      number: 3, state: "open", merged: false,
      htmlUrl: "https://github.com/NaitikVerma6776/nightshift/pull/3",
      headRef: "redline/fix-AaFixture1", headSha: "b".repeat(40), baseRef: "main",
    },
  });
  const { report } = await propose({ github });
  assert.equal(report.status, "failed");
  assert.match(report.reason, /unverifiable pull request/);
  assert.equal(github.created, 0);
  assert.equal(github.closeAttempts, 0);
});

test("zero eligible issues creates no branch, fix, or pull request", async () => {
  const repo = await mkdtemp(join(tmpdir(), "redline-propose-empty-"));
  await runCommand("git", ["init", "-b", "main", repo]);
  await runCommand("git", ["-C", repo, "config", "user.name", "Redline Test"]);
  await runCommand("git", ["-C", repo, "config", "user.email", "redline-test@example.com"]);
  await runCommand("git", ["-C", repo, "config", "commit.gpgsign", "false"]);
  await writeFile(join(repo, "README.md"), "empty\n", "utf8");
  await runCommand("git", ["-C", repo, "add", "."]);
  await runCommand("git", ["-C", repo, "commit", "-m", "fixture"]);
  const remoteAdded = await runCommand("git", ["-C", repo, "remote", "add", "origin", repo]);
  assert.equal(remoteAdded.exitCode, 0, remoteAdded.stderr);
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

test("untrusted provenance blocks proposal before branch push, PR creation, or merge", async () => {
  const github = fakeGitHub({});
  let branchPushes = 0;
  const { report, fixture, before } = await propose({ github, publishBranch: async () => { branchPushes += 1; } });
  assert.equal(report.status, "failed");
  assert.match(report.reason, /Trusted tool execution provenance is unavailable/);
  assert.equal(report.issueKey, "AaFixture1");
  assert.equal(report.pullRequestCreated, false);
  assert.equal(report.pullRequestUrl, null);
  assert.equal(github.created, 0);
  assert.equal(github.closeAttempts, 0);
  assert.equal(branchPushes, 0);
  assert.equal(await currentSha(fixture.repo), before);
  assert.throws(() => assertNotMergeRequest("PUT", "repos/fixture-owner/fixture-repo/pulls/7/merge"), /never merges/);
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
  assert.equal(report.issueResolved, false);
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
  assert.equal(report.issueResolved, true);
  assert.deepEqual(report.newBlockingIssues, ["AaNewBlocker"]);
  assert.equal(github.created, 0);
});

test("an analysis for a different commit cannot satisfy the quality gate", async () => {
  const github = fakeGitHub({});
  const { report } = await propose({
    github,
    sonar: fakeSonar({ issues: [], revision: "0000000000000000000000000000000000000000" }),
  });
  assert.equal(report.status, "failed");
  assert.match(report.reason, /timed out/);
  assert.equal(report.qualityGate, null);
  assert.equal(github.created, 0);
});

test("P0-5 proposal lookup failure and remote change fail safely", async () => {
  const github = fakeGitHub({});
  const lookup = await propose({
    github,
    readRemoteDefaultBranch: async () => {
      throw new Error("remote lookup unavailable");
    },
  });
  assert.equal(lookup.report.status, "failed");
  assert.match(lookup.report.reason, /remote lookup unavailable/);
  assert.equal(lookup.report.defaultBranchShaBefore, "");
  assert.equal(lookup.report.defaultBranchShaAfter, "");

  const changed = await propose({
    github,
    readRemoteDefaultBranch: async () => ({ branch: "main", sha: "a".repeat(40) }),
    verifyRemoteDefaultBranch: async () => {
      throw new Error("Remote default branch changed unexpectedly.");
    },
  });
  assert.equal(changed.report.status, "failed");
  assert.match(changed.report.reason, /changed unexpectedly/);
});

test("P0-5 proposal fails if remote SHA changes during PR handling", async () => {
  const github = fakeGitHub({});
  const initialSha = "a".repeat(40);
  let verifyCalls = 0;
  const result = await propose({
    github,
    readRemoteDefaultBranch: async () => ({ branch: "main", sha: initialSha }),
    verifyRemoteDefaultBranch: async (expected) => {
      verifyCalls += 1;
      if (verifyCalls <= 2) {
        return expected;
      }
      throw new Error("Remote default branch changed during PR handling.");
    },
  });

  assert.equal(verifyCalls, 4);
  assert.equal(github.created, 1);
  assert.equal(github.closeAttempts, 1);
  assert.equal(github.closed, 1);
  assert.equal(github.createdPullRequestOpen, false);
  assert.equal(result.report.status, "failed");
  assert.match(result.report.reason, /changed during PR handling/);
  assert.match(result.report.reason, /was closed/);
  assert.equal(result.report.pullRequestCreated, true);
  assert.equal(result.report.pullRequestUrl, "https://github.com/NaitikVerma6776/nightshift/pull/7");
});

test("final verification failure does not close an existing pull request", async () => {
  const existing: GitHubPullRequest = {
    number: 3,
    state: "open",
    merged: false,
    htmlUrl: "https://github.com/NaitikVerma6776/nightshift/pull/3",
    headRef: "redline/fix-AaFixture1",
    headSha: "fixture",
    baseRef: "main",
  };
  const github = fakeGitHub({ existing });
  let verifyCalls = 0;
  const result = await propose({
    github,
    readRemoteDefaultBranch: async () => ({ branch: "main", sha: "a".repeat(40) }),
    verifyRemoteDefaultBranch: async (expected) => {
      verifyCalls += 1;
      if (verifyCalls <= 2) {
        return expected;
      }
      throw new Error("Remote default branch changed during PR handling.");
    },
  });

  assert.equal(result.report.status, "failed");
  assert.equal(github.created, 0);
  assert.equal(github.closeAttempts, 0);
  assert.equal(github.closed, 0);
});

test("a pull request found during creation is not treated as newly created", async () => {
  const existing: GitHubPullRequest = {
    number: 9,
    state: "open",
    merged: false,
    htmlUrl: "https://github.com/NaitikVerma6776/nightshift/pull/9",
    headRef: "redline/fix-AaFixture1",
    headSha: "fixture",
    baseRef: "main",
  };
  const github = fakeGitHub({ existingOnCreate: existing });
  let verifyCalls = 0;
  const result = await propose({
    github,
    readRemoteDefaultBranch: async () => ({ branch: "main", sha: "a".repeat(40) }),
    verifyRemoteDefaultBranch: async (expected) => {
      verifyCalls += 1;
      if (verifyCalls <= 2) {
        return expected;
      }
      throw new Error("Remote default branch changed during PR handling.");
    },
  });

  assert.equal(result.report.status, "failed");
  assert.equal(github.created, 0);
  assert.equal(github.closeAttempts, 0);
  assert.equal(github.closed, 0);
  assert.equal(existing.state, "open");
});

test("pull request creation failure does not trigger PR cleanup", async () => {
  const github = fakeGitHub({ failCreate: true });
  const { report } = await propose({ github });

  assert.equal(report.status, "failed");
  assert.match(report.reason, /GitHub write failed/);
  assert.equal(github.created, 0);
  assert.equal(github.closeAttempts, 0);
  assert.equal(github.closed, 0);
});

test("failure to close a newly created pull request is reported", async () => {
  const github = fakeGitHub({ failClose: true });
  const initialSha = "a".repeat(40);
  let verifyCalls = 0;
  const result = await propose({
    github,
    readRemoteDefaultBranch: async () => ({ branch: "main", sha: initialSha }),
    verifyRemoteDefaultBranch: async (expected) => {
      verifyCalls += 1;
      if (verifyCalls <= 2) {
        return expected;
      }
      throw new Error("Remote default branch changed during PR handling.");
    },
  });

  assert.equal(result.report.status, "failed");
  assert.match(result.report.reason, /Unable to verify closure of newly created pull request #7/);
  assert.equal(github.created, 1);
  assert.equal(github.closeAttempts, 2);
  assert.equal(github.closed, 0);
  assert.equal(github.createdPullRequestOpen, true);
  assert.equal(result.report.pullRequestUrl, "https://github.com/NaitikVerma6776/nightshift/pull/7");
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
    headSha: "fixture",
    baseRef: "main",
  };
  const github = fakeGitHub({ existing });
  const { report } = await propose({ github });
  assert.equal(report.status, "succeeded");
  assert.equal(report.pullRequestCreated, false);
  assert.equal(report.pullRequestUrl, existing.htmlUrl);
  assert.equal(github.created, 0);
});

test("existing pull requests are searched across every result page", async () => {
  const previousFetch = globalThis.fetch;
  const makePull = (number: number, headRef: string) => ({
    number,
    state: "open",
    merged_at: null,
    html_url: `https://github.com/NaitikVerma6776/nightshift/pull/${number}`,
    head: { ref: headRef, sha: "a".repeat(40) },
    base: { ref: "main" },
  });
  let requests = 0;
  globalThis.fetch = async (input) => {
    requests += 1;
    const url = new URL(String(input));
    const page = url.searchParams.get("page");
    const pulls = page === "1"
      ? Array.from({ length: 100 }, (_, index) => makePull(index + 1, `branch-${index + 1}`))
      : [makePull(101, "redline/fix-AaFixture1")];
    return new Response(JSON.stringify(pulls), { status: 200 });
  };
  try {
    const existing = await new GitHubClient("fixture-token").findOpenPullRequest(
      "NaitikVerma6776",
      "nightshift",
      "redline/fix-AaFixture1",
    );
    assert.equal(existing?.number, 101);
    assert.equal(requests, 2);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("an unverifiable GitHub pull-request response is not treated as an empty list", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("", { status: 409 });
  try {
    await assert.rejects(
      () => new GitHubClient("fixture-token").listOpenPullRequests("NaitikVerma6776", "nightshift"),
      /HTTP 409/,
    );
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("GitHub closes only by setting pull-request state to closed", async () => {
  const previousFetch = globalThis.fetch;
  let requestMethod = "";
  let requestUrl = "";
  let requestBody: unknown;
  globalThis.fetch = async (input, init) => {
    requestMethod = init?.method ?? "";
    requestUrl = String(input);
    requestBody = init?.body ? JSON.parse(String(init.body)) : undefined;
    return new Response(JSON.stringify({
      number: 7,
      state: "closed",
      merged_at: null,
    }), { status: 200 });
  };
  try {
    await new GitHubClient("fixture-token").closePullRequest("NaitikVerma6776", "nightshift", 7);
    assert.equal(requestMethod, "PATCH");
    assert.equal(requestUrl, "https://api.github.com/repos/NaitikVerma6776/nightshift/pulls/7");
    assert.deepEqual(requestBody, { state: "closed" });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("create pull request reports an existing PR as reused", async () => {
  const previousFetch = globalThis.fetch;
  const methods: string[] = [];
  globalThis.fetch = async (_input, init) => {
    methods.push(init?.method ?? "GET");
    return new Response(JSON.stringify([{
      number: 9,
      state: "open",
      merged_at: null,
      html_url: "https://github.com/NaitikVerma6776/nightshift/pull/9",
      head: { ref: "redline/fix-AaFixture1", sha: "a".repeat(40) },
      base: { ref: "main" },
    }]), { status: 200 });
  };
  try {
    const creation = await new GitHubClient("fixture-token").createPullRequest({
      owner: "NaitikVerma6776",
      repo: "nightshift",
      title: "Fix issue",
      body: "Validated fix",
      head: "redline/fix-AaFixture1",
      base: "main",
    });
    assert.equal(creation.created, false);
    assert.equal(creation.pullRequest.number, 9);
    assert.deepEqual(methods, ["GET"]);
  } finally {
    globalThis.fetch = previousFetch;
  }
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
