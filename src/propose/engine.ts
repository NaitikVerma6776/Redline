import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assertIsolatedBranch,
  assertWorktreeReady,
  commitIsolatedChanges,
  currentSha,
  pushIsolatedBranch,
} from "../adapters/git.js";
import { GitHubClient, type GitHubPullRequest, type GitHubWriteAccess } from "../adapters/github.js";
import { gateAllowsProposal, SonarClient, type SonarAnalysis, type SonarIssue, type SonarQualityGate } from "../adapters/sonar.js";
import { repositoryTestFailureReason, runRepositoryTests } from "../adapters/tests.js";
import { intendedRepository, type RedlineConfig } from "../config.js";
import type { FixAttemptReport } from "../fix/engine.js";
import { assertProductionFixTarget } from "../fix/engine.js";
import { appendRunLog, redactSecrets } from "../log.js";
import type { RedlinePaths } from "../paths.js";
import { assertProductionScanTarget } from "../scan/scanner.js";
import type { ScanReport } from "../scan/types.js";
import type { ProposalReport } from "./types.js";

export interface ProposalGitHub {
  verifyWriteAccess(owner: string, repo: string): Promise<GitHubWriteAccess>;
  findOpenPullRequest(owner: string, repo: string, headBranch: string): Promise<GitHubPullRequest | undefined>;
  createPullRequest(options: {
    readonly owner: string;
    readonly repo: string;
    readonly title: string;
    readonly body: string;
    readonly head: string;
    readonly base: string;
  }): Promise<GitHubPullRequest>;
}

export interface ProposalSonar {
  analyses(projectKey: string, options?: { branch?: string; pullRequest?: string }): Promise<readonly SonarAnalysis[]>;
  qualityGate(projectKey: string, options?: { branch?: string; pullRequest?: string }): Promise<SonarQualityGate>;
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
  readonly github?: ProposalGitHub;
  readonly sonar?: ProposalSonar;
  readonly publishBranch?: (worktreePath: string, branch: string) => Promise<void>;
  readonly pollAttempts?: number;
  readonly pollIntervalMs?: number;
  readonly pollTimeoutMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly mocked?: boolean;
}

const BLOCKING = new Set(["BLOCKER", "CRITICAL"]);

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
    `${redactSecrets(JSON.stringify(report, null, 2))}\n`,
    "utf8",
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
    try {
      const analyses = await sonar.analyses(projectKey, { branch });
      const match = analyses.find((analysis) => analysis.revision === commitSha) ?? analyses[0];
      if (match && (!match.revision || match.revision === commitSha)) {
        return match;
      }
    } catch {
      // Branch analysis may be absent until SonarQube finishes.
    }
    if (attempt < options.attempts) {
      await options.sleep(options.intervalMs);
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
  const defaultBranchShaBefore = await currentSha(options.repoPath);
  const logPath = join(paths.runs, `phase2d-${Date.now()}.jsonl`);
  const mocked = options.mocked === true;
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
      defaultBranchShaAfter: await currentSha(options.repoPath),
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
  let githubWriteAccess: boolean | null = null;
  let testsPassed: boolean | null = null;

  try {
    assertIsolatedBranch(options.fix.branch, options.defaultBranch);
    await assertWorktreeReady({
      repo: options.repoPath,
      worktreePath: options.fix.worktreePath,
      branch: options.fix.branch,
      defaultBranch: options.defaultBranch,
    });

    const tests = await runRepositoryTests(options.fix.worktreePath);
    testsPassed = tests.passed;
    if (!tests.passed) {
      throw new Error(repositoryTestFailureReason(tests, "proposal"));
    }

    commitSha = await commitIsolatedChanges({
      worktreePath: options.fix.worktreePath,
      defaultBranch: options.defaultBranch,
      message: `Fix SonarQube issue ${issue.key}`,
    });
    const defaultAfterCommit = await currentSha(options.repoPath);
    if (defaultAfterCommit !== defaultBranchShaBefore) {
      throw new Error("Default branch SHA changed during proposal.");
    }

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
    await appendRunLog(logPath, {
      event: "branch_published",
      branch: options.fix.branch,
      commitSha,
      issueKey: issue.key,
    });

    const analysis = await pollBranchAnalysis(sonar, config.sonarProjectKey, options.fix.branch, commitSha, {
      attempts: options.pollAttempts ?? 24,
      intervalMs: options.pollIntervalMs ?? 5000,
      timeoutMs: options.pollTimeoutMs ?? 180_000,
      sleep,
    });
    analysisId = analysis.key;

    const gate = await sonar.qualityGate(config.sonarProjectKey, { branch: options.fix.branch });
    qualityGate = gate.status;
    if (!gateAllowsProposal(gate.status)) {
      throw new Error(`Quality gate ${gate.status} does not allow a pull request.`);
    }

    const openOnBranch = await sonar.searchScopedOpenIssues(config.sonarProjectKey, { branch: options.fix.branch });
    const issueResolved = !openOnBranch.issues.some((item) => item.key === issue.key);
    if (!issueResolved) {
      throw new Error("The original SonarQube issue is still open on the fix branch.");
    }

    const baselineKeys = new Set(options.scan.issues.map((item) => item.key));
    const newBlockingIssues = openOnBranch.issues
      .filter((item) => BLOCKING.has(item.severity) && !baselineKeys.has(item.key))
      .map((item) => item.key);
    if (newBlockingIssues.length > 0) {
      throw new Error("The fix branch introduced a new blocking or critical issue.");
    }

    const existing = await github.findOpenPullRequest(config.githubOwner, config.githubRepo, options.fix.branch);
    const pull = existing
      ? existing
      : await github.createPullRequest({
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
    if (pull.merged) {
      throw new Error("Refusing a merged pull request.");
    }

    const report: ProposalReport = {
      started: true,
      status: "succeeded",
      reason: existing ? "Existing pull request reused after validation." : "Validation passed and an unmerged pull request is open.",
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
      pullRequestCreated: !existing,
      defaultBranchShaBefore,
      defaultBranchShaAfter: await currentSha(options.repoPath),
      mocked,
    };
    await appendRunLog(logPath, {
      event: "proposal_succeeded",
      issueKey: issue.key,
      pullRequestUrl: pull.htmlUrl,
      created: !existing,
    });
    await writeReport(paths, report);
    return report;
  } catch (error) {
    const report = emptyReport("failed", redactSecrets(error instanceof Error ? error.message : String(error)), defaultBranchShaBefore, {
      started: true,
      issueKey: issue.key,
      branch: options.fix.branch,
      commitSha,
      analysisId,
      qualityGate,
      testsPassed,
      githubWriteAccess,
      defaultBranchShaAfter: await currentSha(options.repoPath),
      mocked,
    });
    await appendRunLog(logPath, { event: "proposal_failed", issueKey: issue.key, reason: report.reason });
    await writeReport(paths, report);
    return report;
  }
}
