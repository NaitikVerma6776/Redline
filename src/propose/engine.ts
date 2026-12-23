import { assertWorktreeFingerprint } from "../adapters/worktree-fingerprint.js";
import { assertFixDiffSafe } from "../fix/engine.js";
import { snapshotIgnoredFiles, changedFiles } from "../adapters/git.js";
import { requireTrustedToolProvenance } from "../fix/tools.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assertIsolatedBranch,
  assertWorktreeReady,
  commitIsolatedChanges,
  pushIsolatedBranch,
  readRemoteDefaultBranch,
  verifyRemoteDefaultBranch,
  verifyPublishedCommit,
  type RemoteDefaultBranch,
} from "../adapters/git.js";
import {
  GitHubClient,
  type GitHubCommitCheckSnapshot,
  type GitHubPullRequest,
  type GitHubPullRequestCreation,
  type GitHubWriteAccess,
} from "../adapters/github.js";
import { parseRequiredCheckNames, waitForSuccessfulCommitChecks } from "./commit-checks.js";
import { gateAllowsProposal, SonarClient, SonarClientError, type SonarAnalysis, type SonarIssue, type SonarQualityGate } from "../adapters/sonar.js";
import { repositoryTestFailureReason, runRepositoryTests } from "../adapters/tests.js";
import { intendedRepository, type RedlineConfig } from "../config.js";
import type { FixAttemptReport } from "../fix/engine.js";
import { assertProductionFixTarget } from "../fix/engine.js";
import { appendRunLog, redactSecrets, serializeRedactedJson } from "../log.js";
import type { RedlinePaths } from "../paths.js";
import { assertProductionScanTarget } from "../scan/scanner.js";
import type { ScanReport } from "../scan/types.js";
import type { ProposalReport } from "./types.js";

export interface ProposalGitHub {
  verifyWriteAccess(owner: string, repo: string): Promise<GitHubWriteAccess>;
  getCommitChecks(owner: string, repo: string, sha: string, signal?: AbortSignal): Promise<GitHubCommitCheckSnapshot>;
  findOpenPullRequest(owner: string, repo: string, headBranch: string): Promise<GitHubPullRequest | undefined>;
  createPullRequest(options: {
    readonly owner: string;
    readonly repo: string;
    readonly title: string;
    readonly body: string;
    readonly head: string;
    readonly base: string;
  }): Promise<GitHubPullRequestCreation>;
  closePullRequest(owner: string, repo: string, number: number): Promise<void>;
}

export interface ProposalSonar {
  analyses(projectKey: string, options?: { branch?: string; pullRequest?: string }): Promise<readonly SonarAnalysis[]>;
  qualityGate(
    projectKey: string,
    options?: { branch?: string; pullRequest?: string; analysisId?: string },
  ): Promise<SonarQualityGate>;
  searchScopedOpenIssues(
    projectKey: string,
    options?: { branch?: string; pullRequest?: string; severities?: string },
  ): Promise<{ total: number; issues: readonly SonarIssue[] }>;
}

export interface ProposalOptions {
  readonly repoPath: string;
  readonly defaultBranch: string;
  readonly scan: ScanReport;
  readonly fix: FixAttemptReport;
  readonly readRemoteDefaultBranch?: () => Promise<RemoteDefaultBranch>;
  readonly verifyRemoteDefaultBranch?: (expected: RemoteDefaultBranch) => Promise<RemoteDefaultBranch>;
  readonly github?: ProposalGitHub;
  readonly sonar?: ProposalSonar;
  readonly publishBranch?: (worktreePath: string, branch: string) => Promise<void>;
  readonly pollAttempts?: number;
  readonly pollIntervalMs?: number;
  readonly pollTimeoutMs?: number;
  readonly githubCheckAttempts?: number;
  readonly githubCheckIntervalMs?: number;
  readonly githubCheckTimeoutMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly mocked?: boolean;
}

const BLOCKING = new Set(["BLOCKER", "CRITICAL"]);

function pollingLimit(value: number | undefined, name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  const parsed = value ?? (raw === undefined ? fallback : /^\d+$/.test(raw) ? Number(raw) : NaN);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid ${name}; expected an integer from ${min} to ${max}.`);
  }
  return parsed;
}

export async function verifyLatestAnalysis(
  sonar: ProposalSonar, projectKey: string, branch: string, revision: string, analysisId: string,
): Promise<void> {
  const latest = (await sonar.analyses(projectKey, { branch }))[0];
  if (!latest?.key?.trim() || latest.key !== analysisId || latest.revision !== revision) {
    throw new Error("The latest SonarQube branch analysis changed or no longer matches the validated commit.");
  }
}

export function isProposalPullRequest(
  pull: GitHubPullRequest,
  branch: string,
  base: string,
  expectedSha: string,
): boolean {
  return Number.isSafeInteger(pull.number) &&
    pull.number > 0 &&
    pull.state === "open" &&
    !pull.merged &&
    typeof pull.htmlUrl === "string" &&
    Boolean(pull.htmlUrl.trim()) &&
    typeof pull.headRef === "string" &&
    pull.headRef === branch &&
    typeof pull.baseRef === "string" &&
    pull.baseRef === base &&
    /^[0-9a-f]{40}$/i.test(pull.headSha) &&
    pull.headSha.toLowerCase() === expectedSha.toLowerCase();
}

function emptyReport(
  status: ProposalReport["status"],
  reason: string,
  sha: string,
  extras: Partial<ProposalReport> = {},
): ProposalReport {
  return {
    started: extras.started ?? false,
    status,
    reason,
    issueKey: extras.issueKey ?? null,
    branch: extras.branch ?? null,
    commitSha: extras.commitSha ?? null,
    analysisId: extras.analysisId ?? null,
    qualityGate: extras.qualityGate ?? null,
    issueResolved: extras.issueResolved ?? null,
    newBlockingIssues: extras.newBlockingIssues ?? [],
    testsPassed: extras.testsPassed ?? null,
    githubWriteAccess: extras.githubWriteAccess ?? null,
    pullRequestUrl: extras.pullRequestUrl ?? null,
    pullRequestCreated: extras.pullRequestCreated ?? false,
    defaultBranchShaBefore: sha,
    defaultBranchShaAfter: extras.defaultBranchShaAfter ?? sha,
    mocked: extras.mocked ?? false,
  };
}

async function writeReport(paths: RedlinePaths, report: ProposalReport): Promise<void> {
  await mkdir(paths.evidence, { recursive: true });
  await writeFile(
    join(paths.evidence, "phase-2d-proposal-report.json"),
    `${serializeRedactedJson(report)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
}

async function pollBranchAnalysis(
  sonar: ProposalSonar,
  projectKey: string,
  branch: string,
  commitSha: string,
  options: {
    readonly attempts: number;
    readonly intervalMs: number;
    readonly timeoutMs: number;
    readonly sleep: (ms: number) => Promise<void>;
  },
): Promise<SonarAnalysis> {
  const started = Date.now();
  for (let attempt = 1; attempt <= options.attempts; attempt += 1) {
    if (Date.now() - started > options.timeoutMs) {
      break;
    }
    let analyses: readonly SonarAnalysis[];
    try {
      analyses = await sonar.analyses(projectKey, { branch });
    } catch (error) {
      // A branch may not exist until its first analysis. Surface other failures.
      if (!(error instanceof SonarClientError) || error.status !== 404) {
        throw error;
      }
      analyses = [];
    }
    // Only the newest analysis describes the branch's current issue state.
    const latest = analyses[0];
    const match = latest?.revision === commitSha ? latest : undefined;
    if (match) {
      if (!match.key?.trim()) {
        throw new Error("SonarQube post-fix analysis is missing an analysis ID.");
      }
      return match;
    }
    if (attempt < options.attempts) {
      await options.sleep(Math.min(options.intervalMs, Math.max(0, options.timeoutMs - (Date.now() - started))));
    }
  }
  throw new Error("SonarQube analysis timed out.");
}

export async function runProposalEngine(
  config: RedlineConfig,
  paths: RedlinePaths,
  options: ProposalOptions,
): Promise<ProposalReport> {
  assertProductionFixTarget(options.repoPath);
  assertProductionScanTarget(config);
  const logPath = join(paths.runs, `phase2d-${Date.now()}.jsonl`);
  const mocked = options.mocked === true;
  const readRemote = options.readRemoteDefaultBranch ??
    (async () => readRemoteDefaultBranch(options.repoPath));
  let remoteBefore: RemoteDefaultBranch;
  try {
    remoteBefore = await readRemote();
  } catch (error) {
    const reason = redactSecrets(error instanceof Error ? error.message : "Unable to verify the remote default branch reference.");
    const report = emptyReport("failed", reason, "", { mocked });
    await appendRunLog(logPath, { event: "proposal_failed", reason });
    await writeReport(paths, report);
    return report;
  }
  const defaultBranchShaBefore = remoteBefore.sha;
  if (remoteBefore.branch !== options.defaultBranch) {
    const reason = `Configured default branch ${options.defaultBranch} does not match remote default branch ${remoteBefore.branch}.`;
    const report = emptyReport("failed", reason, defaultBranchShaBefore, { mocked });
    await appendRunLog(logPath, { event: "proposal_failed", reason });
    await writeReport(paths, report);
    return report;
  }
  const verifyRemote = options.verifyRemoteDefaultBranch ??
    (async (expected: RemoteDefaultBranch) =>
      verifyRemoteDefaultBranch(options.repoPath, expected));
  await appendRunLog(logPath, {
    event: "proposal_start",
    repository: intendedRepository(config),
    eligible: options.scan.eligibleForPhase2C,
  });

  if (options.scan.scannerStatus !== "success") {
    const report = emptyReport("failed", "Phase 2D requires a successful Phase 2B scan.", defaultBranchShaBefore, {
      mocked,
    });
    await writeReport(paths, report);
    return report;
  }

  if (!options.scan.eligibleForPhase2C || options.scan.issues.every((issue) => !issue.eligibleForPhase2C)) {
    const github = options.github ?? new GitHubClient(config.githubToken);
    let githubWriteAccess: boolean | null = null;
    try {
      githubWriteAccess = (await github.verifyWriteAccess(config.githubOwner, config.githubRepo)).writable;
    } catch {
      githubWriteAccess = false;
    }
    const report = emptyReport("no_eligible_issue", "No pull request was created.", defaultBranchShaBefore, {
      githubWriteAccess,
      defaultBranchShaAfter: remoteBefore.sha,
      mocked,
    });
    await appendRunLog(logPath, { event: "proposal_skipped", reason: report.reason });
    await writeReport(paths, report);
    return report;
  }

  if (options.fix.status !== "succeeded" || options.fix.testPassed !== true || !options.fix.issueKey || !options.fix.branch || !options.fix.worktreePath) {
    const report = emptyReport("rejected", "Phase 2D only processes a successful Phase 2C fix.", defaultBranchShaBefore, {
      started: true,
      issueKey: options.fix.issueKey,
      mocked,
    });
    await writeReport(paths, report);
    return report;
  }

  const issue = options.scan.issues.find((item) => item.key === options.fix.issueKey);
  if (!issue || !issue.eligibleForPhase2C) {
    const report = emptyReport("rejected", "The successful fix does not match an eligible scanned issue.", defaultBranchShaBefore, {
      started: true,
      issueKey: options.fix.issueKey,
      mocked,
    });
    await writeReport(paths, report);
    return report;
  }

  const github = options.github ?? new GitHubClient(config.githubToken);
  const sonar = options.sonar ?? new SonarClient(config.sonarHostUrl, config.sonarToken);
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let commitSha: string | null = null;
  let analysisId: string | null = null;
  let qualityGate: string | null = null;
  let issueResolved: boolean | null = null;
  let newBlockingIssues: string[] = [];
  let githubWriteAccess: boolean | null = null;
  let testsPassed: boolean | null = null;
  let createdPullRequest: GitHubPullRequest | null = null;
  let createdPullRequestUrl: string | null = null;
  let createdPullRequestByAttempt = false;
  let createdPullRequestCleanupIssue: string | null = null;

  try {
    const polling = {
      attempts: pollingLimit(options.pollAttempts, "REDLINE_SONAR_POLL_ATTEMPTS", 60, 1, 180),
      intervalMs: pollingLimit(options.pollIntervalMs, "REDLINE_SONAR_POLL_INTERVAL_MS", 5000, 0, 30_000),
      timeoutMs: pollingLimit(options.pollTimeoutMs, "REDLINE_SONAR_POLL_TIMEOUT_MS", 300_000, 1, 900_000),
      sleep,
    };
    assertIsolatedBranch(options.fix.branch, options.defaultBranch);
    await assertWorktreeReady({
      repo: options.repoPath,
      worktreePath: options.fix.worktreePath,
      branch: options.fix.branch,
      defaultBranch: options.defaultBranch,
    });

    if (!options.fix.worktreeFingerprint || !options.fix.baseSha) {
      throw new Error("Fix lacks a validated worktree fingerprint or base SHA.");
    }
    const worktree = options.fix.worktreePath;
    const fingerprint = options.fix.worktreeFingerprint;
    const baseSha = options.fix.baseSha;
    const ignoredBaseline = await snapshotIgnoredFiles(worktree);
    const revalidate = async () => {
      await assertWorktreeFingerprint(worktree, fingerprint);
      await assertFixDiffSafe(worktree, baseSha, await changedFiles(worktree, ignoredBaseline),
        { ignoredFilesBefore: ignoredBaseline });
    };
    // A persisted report cannot authenticate subprocess tool execution.
    requireTrustedToolProvenance();
    const requiredCheckNames = parseRequiredCheckNames(process.env.REDLINE_GITHUB_REQUIRED_CHECKS);
    await revalidate();
    const tests = await runRepositoryTests(worktree);
    testsPassed = tests.passed;
    if (!tests.passed) {
      throw new Error(repositoryTestFailureReason(tests, "proposal"));
    }

    await revalidate();
    const publishedSha = await commitIsolatedChanges({
      expectedFingerprint: fingerprint,
      worktreePath: options.fix.worktreePath,
      defaultBranch: options.defaultBranch,
      message: `Fix SonarQube issue ${issue.key}`,
    });
    commitSha = publishedSha;
    await verifyRemote(remoteBefore);

    const access = await github.verifyWriteAccess(config.githubOwner, config.githubRepo);
    githubWriteAccess = access.writable;
    if (!access.writable) {
      throw new Error("GitHub write access is not available.");
    }

    const publish =
      options.publishBranch ??
      ((worktreePath, branch) =>
        pushIsolatedBranch({
          worktreePath,
          branch,
          defaultBranch: options.defaultBranch,
        }));
    await publish(options.fix.worktreePath, options.fix.branch);
    await verifyPublishedCommit(options.fix.worktreePath, options.fix.branch, publishedSha);
    await appendRunLog(logPath, {
      event: "branch_published",
      branch: options.fix.branch,
      commitSha: publishedSha,
      issueKey: issue.key,
    });

    // These are commit checks collected before the PR exists, not PR-specific checks.
    // Every result is bound to the pushed commit and the configured repository.
    const githubChecks = await waitForSuccessfulCommitChecks({
      repository: intendedRepository(config),
      sha: publishedSha,
      requiredCheckNames,
      read: (signal) => github.getCommitChecks(config.githubOwner, config.githubRepo, publishedSha, signal),
      attempts: pollingLimit(options.githubCheckAttempts, "REDLINE_GITHUB_CHECK_ATTEMPTS", 60, 1, 180),
      intervalMs: pollingLimit(options.githubCheckIntervalMs, "REDLINE_GITHUB_CHECK_INTERVAL_MS", 5000, 0, 30_000),
      timeoutMs: pollingLimit(options.githubCheckTimeoutMs, "REDLINE_GITHUB_CHECK_TIMEOUT_MS", 300_000, 1, 900_000),
      sleep,
    });
    await verifyPublishedCommit(options.fix.worktreePath, options.fix.branch, publishedSha);
    await appendRunLog(logPath, {
      event: "commit_checks_passed",
      commitSha: publishedSha,
      checkRuns: githubChecks.checkRuns.length,
      commitStatuses: githubChecks.statuses.length,
    });

    const analysis = await pollBranchAnalysis(sonar, config.sonarProjectKey, options.fix.branch, commitSha, polling);
    analysisId = analysis.key;

    if (analysis.revision !== commitSha) {
      throw new Error("SonarQube analysis revision does not match the fix commit.");
    }
    if (!analysis.key?.trim()) {
      throw new Error("SonarQube post-fix analysis is missing an analysis ID.");
    }
    const gate = await sonar.qualityGate(config.sonarProjectKey, { analysisId: analysis.key });
    qualityGate = gate.status;
    if (!gateAllowsProposal(gate.status)) {
      throw new Error(`Quality gate ${gate.status} does not allow a pull request.`);
    }

    const openOnBranch = await sonar.searchScopedOpenIssues(config.sonarProjectKey, { branch: options.fix.branch });
    await verifyLatestAnalysis(sonar, config.sonarProjectKey, options.fix.branch, commitSha, analysis.key);
    if (openOnBranch.total !== openOnBranch.issues.length) {
      throw new Error("SonarQube returned an incomplete branch issue list.");
    }
    issueResolved = !openOnBranch.issues.some((item) => item.key === issue.key);
    if (!issueResolved) {
      throw new Error("The original SonarQube issue is still open on the fix branch.");
    }

    const baselineKeys = new Set(options.scan.issues.map((item) => item.key));
    newBlockingIssues = openOnBranch.issues
      .filter((item) => BLOCKING.has(item.severity) && !baselineKeys.has(item.key))
      .map((item) => item.key);
    if (newBlockingIssues.length > 0) {
      throw new Error("The fix branch introduced a new blocking or critical issue.");
    }

    await verifyRemote(remoteBefore);
    await verifyPublishedCommit(options.fix.worktreePath, options.fix.branch, commitSha);
    const existing = await github.findOpenPullRequest(config.githubOwner, config.githubRepo, options.fix.branch);
    await verifyPublishedCommit(options.fix.worktreePath, options.fix.branch, commitSha);
    await verifyLatestAnalysis(sonar, config.sonarProjectKey, options.fix.branch, commitSha, analysis.key);
    let pull: GitHubPullRequest;
    let pullRequestCreated = false;
    if (existing) {
      pull = existing;
    } else {
      const creation = await github.createPullRequest({
          owner: config.githubOwner,
          repo: config.githubRepo,
          title: `Fix ${issue.rule} (${issue.key})`,
          body: [
            `Resolves SonarQube issue ${issue.key}.`,
            `Commit: ${commitSha}`,
            `Analysis: ${analysisId}`,
            `Quality gate: ${qualityGate}`,
            "This pull request is left unmerged.",
          ].join("\n"),
          head: options.fix.branch,
          base: options.defaultBranch,
        });
      pull = creation.pullRequest;
      pullRequestCreated = creation.created;
      if (creation.created) {
        createdPullRequestByAttempt = true;
        createdPullRequestUrl =
          typeof pull.htmlUrl === "string" && pull.htmlUrl.trim() ? pull.htmlUrl : null;
        if (Number.isSafeInteger(pull.number) && pull.number > 0 && pull.state === "open" && !pull.merged) {
          createdPullRequest = pull;
        } else if (pull.state !== "closed" && !pull.merged) {
          createdPullRequestCleanupIssue =
            "GitHub reported creating an open pull request, but its identity could not be verified for safe cleanup.";
        }
      }
    }
    if (pull.merged) {
      throw new Error("Refusing a merged pull request.");
    }
    if (!isProposalPullRequest(pull, options.fix.branch, options.defaultBranch, commitSha)) {
      throw new Error("GitHub returned an unverifiable pull request.");
    }
    await verifyPublishedCommit(options.fix.worktreePath, options.fix.branch, commitSha);

    const remoteAfterProposal = await verifyRemote(remoteBefore);
    const report: ProposalReport = {
      started: true,
      status: "succeeded",
      reason: pullRequestCreated
        ? "Validation passed and an unmerged pull request is open."
        : "Existing pull request reused after validation.",
      issueKey: issue.key,
      branch: options.fix.branch,
      commitSha,
      analysisId,
      qualityGate,
      issueResolved: true,
      newBlockingIssues: [],
      testsPassed: true,
      githubWriteAccess: true,
      pullRequestUrl: pull.htmlUrl,
      pullRequestCreated,
      defaultBranchShaBefore,
      defaultBranchShaAfter: remoteAfterProposal.sha,
      mocked,
    };
    await appendRunLog(logPath, {
      event: "proposal_succeeded",
      issueKey: issue.key,
      pullRequestUrl: pull.htmlUrl,
      created: pullRequestCreated,
    });
    await writeReport(paths, report);
    return report;
  } catch (error) {
    let cleanupReason: string | null = createdPullRequestCleanupIssue;
    let pullRequestClosed = false;
    if (createdPullRequest) {
      let closeError: unknown = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await github.closePullRequest(
            config.githubOwner,
            config.githubRepo,
            createdPullRequest.number,
          );
          pullRequestClosed = true;
          break;
        } catch (error) {
          closeError = error;
        }
      }
      if (!pullRequestClosed) {
        const detail = closeError instanceof Error ? closeError.message : String(closeError);
        cleanupReason =
          `Unable to verify closure of newly created pull request #${createdPullRequest.number}: ${detail}`;
      }
    }

    let reason = error instanceof Error ? error.message : String(error);
    if (pullRequestClosed && createdPullRequest) {
      reason += ` Newly created pull request #${createdPullRequest.number} was closed.`;
    } else if (cleanupReason) {
      reason += ` ${cleanupReason}`;
    }

    let defaultBranchShaAfter = remoteBefore.sha;
    try {
      const remoteAfter = await verifyRemote(remoteBefore);
      defaultBranchShaAfter = remoteAfter.sha;
    } catch {
      try {
        defaultBranchShaAfter = (await readRemote()).sha;
      } catch {
        defaultBranchShaAfter = "";
      }
    }
    const report = emptyReport("failed", redactSecrets(reason), defaultBranchShaBefore, {
      started: true,
      issueKey: issue.key,
      branch: options.fix.branch,
      commitSha,
      analysisId,
      qualityGate,
      issueResolved,
      newBlockingIssues,
      testsPassed,
      githubWriteAccess,
      pullRequestUrl: createdPullRequestUrl,
      pullRequestCreated: createdPullRequestByAttempt,
      defaultBranchShaAfter,
      mocked,
    });
    await appendRunLog(logPath, {
      event: "proposal_failed",
      issueKey: issue.key,
      reason: report.reason,
      pullRequestUrl: createdPullRequestUrl,
      pullRequestClosed,
    });
    await writeReport(paths, report);
    return report;
  }
}
