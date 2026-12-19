import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  assertIsolatedBranch,
  changedFiles,
  createIsolatedWorktree,
  currentSha,
  removeIsolatedWorktree,
} from "../adapters/git.js";
import {
  formatTestEvidence,
  repositoryTestFailureReason,
  runRelevantRepositoryTests,
  runRepositoryTests,
} from "../adapters/tests.js";
import { intendedRepository, type RedlineConfig } from "../config.js";
import { appendRunLog, redactSecrets } from "../log.js";
import type { RedlinePaths } from "../paths.js";
import type { ScanReport, ScannedIssue } from "../scan/types.js";
import { assertGenuineFixEvidence } from "./tools.js";
import { runRealTirionFix, type TirionFixRunner } from "./tirion-runner.js";

export interface FixEngineOptions {
  readonly repoPath: string;
  readonly defaultBranch: string;
  readonly startPoint: string;
  readonly worktreeRoot: string;
  readonly timeoutSeconds?: number;
  readonly maxToolCalls?: number;
  readonly runner?: TirionFixRunner;
}

export interface FixAttemptReport {
  readonly started: boolean;
  readonly status: "no_eligible_issue" | "rejected" | "failed" | "succeeded";
  readonly reason: string;
  readonly issueKey: string | null;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly changedFiles: readonly string[];
  readonly testPassed: boolean | null;
  readonly toolCalls: number;
  readonly defaultBranchShaBefore: string;
  readonly defaultBranchShaAfter: string;
  readonly evidenceDir: string | null;
}

const DISPOSABLE_REPOS = ["redline-phase15-sonar", "redline-phase1-probe-20261218193744"];

function branchName(issueKey: string): string {
  return `redline/fix-${issueKey.replace(/[^A-Za-z0-9._-]/g, "-")}`;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function assertInsideWorktree(worktreePath: string, relativePath: string): string {
  if (!relativePath || isAbsolute(relativePath) || relativePath.split(/[\\/]/).includes("..")) {
    throw new Error("Issue file path is outside the isolated worktree.");
  }
  const resolved = resolve(worktreePath, relativePath);
  const offset = relative(resolve(worktreePath), resolved);
  if (!offset || offset.startsWith("..") || isAbsolute(offset)) {
    throw new Error("Issue file path is outside the isolated worktree.");
  }
  return resolved;
}

export function assertProductionFixTarget(repoPath: string): void {
  const normalized = repoPath.replace(/\\/g, "/").toLowerCase();
  if (DISPOSABLE_REPOS.some((name) => normalized.includes(name))) {
    throw new Error("Refusing to run the autonomous fixer against the disposable Phase 1.5 repository.");
  }
}

export function selectEligibleIssue(report: ScanReport): ScannedIssue | null {
  if (report.scannerStatus !== "success") {
    throw new Error("Phase 2C requires a successful Phase 2B scan report.");
  }
  return report.issues.find((issue) => issue.eligibleForPhase2C && !issue.manualReview) ?? null;
}

export function assertIssueEligible(issue: ScannedIssue): void {
  if (!issue.key || !issue.rule || !issue.filePath || !issue.message) {
    throw new Error("Issue record is incomplete and cannot be fixed automatically.");
  }
  if (issue.filePath.split(/[\\/]/).includes("..") || isAbsolute(issue.filePath)) {
    throw new Error("Issue file path is ambiguous or outside the repository.");
  }
  if (issue.manualReview || !issue.eligibleForPhase2C) {
    throw new Error(issue.reviewReason ?? "Issue is not eligible for autonomous fixing.");
  }
  if (issue.category !== "BUG" && issue.category !== "CODE_SMELL") {
    throw new Error(`Issue category ${issue.category} is not eligible for autonomous fixing.`);
  }
}

async function readOptional(path: string): Promise<string | null> {
  try {
    const text = await readFile(path, "utf8");
    return text.length > 8000 ? `${text.slice(0, 8000)}\n/* truncated */` : text;
  } catch {
    return null;
  }
}

async function buildPrompt(issue: ScannedIssue, worktreePath: string): Promise<string> {
  const sourcePath = assertInsideWorktree(worktreePath, issue.filePath ?? "");
  const source = await readOptional(sourcePath);
  if (source === null) {
    throw new Error("The issue file is missing from the isolated worktree.");
  }
  const base = (issue.filePath ?? "").replace(/\.[^.]+$/, "");
  const testCandidates = [`${base}.test.js`, `${base}.test.ts`, `${base}.spec.js`];
  const tests: string[] = [];
  for (const candidate of testCandidates) {
    const text = await readOptional(assertInsideWorktree(worktreePath, candidate));
    if (text !== null) {
      tests.push(`Applicable test ${candidate}:\n${text}`);
    }
  }
  return [
    "Investigate this genuine SonarQube issue before changing any code.",
    `Issue key: ${issue.key}`,
    `Rule: ${issue.rule}`,
    `Type: ${issue.type}`,
    `Severity: ${issue.severity}`,
    `File: ${issue.filePath}`,
    `Line: ${issue.line ?? "unknown"}`,
    `Message: ${issue.message}`,
    "Relevant source file:",
    source,
    tests.length > 0 ? tests.join("\n\n") : "No colocated test file was found. Use the repository test suite.",
    "Use tools to read the relevant source file and any related tests first.",
    "Only after investigation, edit the files needed to fix this issue.",
    "Do not modify files outside this worktree.",
    "Do not commit, push, or open a pull request.",
    "Run the repository tests after the edit.",
  ].join("\n");
}

export async function runFixEngine(
  config: RedlineConfig,
  paths: RedlinePaths,
  scan: ScanReport,
  options: FixEngineOptions,
): Promise<FixAttemptReport> {
  assertProductionFixTarget(options.repoPath);
  const defaultBranchShaBefore = await currentSha(options.repoPath);
  const logPath = join(paths.runs, `phase2c-${Date.now()}.jsonl`);
  await appendRunLog(logPath, {
    event: "fix_start",
    repository: intendedRepository(config),
    projectKey: scan.projectKey,
    eligible: scan.eligibleForPhase2C,
  });

  const issue = selectEligibleIssue(scan);
  if (!issue) {
    const report: FixAttemptReport = {
      started: false,
      status: "no_eligible_issue",
      reason: "No autonomous fix was started.",
      issueKey: null,
      branch: null,
      worktreePath: null,
      changedFiles: [],
      testPassed: null,
      toolCalls: 0,
      defaultBranchShaBefore,
      defaultBranchShaAfter: await currentSha(options.repoPath),
      evidenceDir: null,
    };
    await appendRunLog(logPath, { event: "fix_skipped", reason: report.reason });
    await writeReport(paths, report);
    return report;
  }

  try {
    assertIssueEligible(issue);
  } catch (error) {
    const report: FixAttemptReport = {
      started: false,
      status: "rejected",
      reason: error instanceof Error ? error.message : String(error),
      issueKey: issue.key,
      branch: null,
      worktreePath: null,
      changedFiles: [],
      testPassed: null,
      toolCalls: 0,
      defaultBranchShaBefore,
      defaultBranchShaAfter: await currentSha(options.repoPath),
      evidenceDir: null,
    };
    await appendRunLog(logPath, { event: "fix_rejected", issueKey: issue.key, reason: report.reason });
    await writeReport(paths, report);
    return report;
  }

  const branch = branchName(issue.key);
  assertIsolatedBranch(branch, options.defaultBranch);
  const worktreePath = join(options.worktreeRoot, branch.replace(/[\\/]/g, "-"));
  const evidenceDir = join(paths.evidence, `phase2c-${issue.key}`);
  await mkdir(options.worktreeRoot, { recursive: true });
  await mkdir(evidenceDir, { recursive: true });

  let created = false;
  let toolCalls = 0;
  let testsStarted = false;
  let testPassed: boolean | null = null;
  let files: readonly string[] = [];
  try {
    if (await exists(worktreePath)) {
      await removeIsolatedWorktree({
        repo: options.repoPath,
        worktreePath,
        branch,
        defaultBranch: options.defaultBranch,
      });
      await appendRunLog(logPath, { event: "abandoned_worktree_removed", branch, worktreePath });
    }
    await createIsolatedWorktree({
      repo: options.repoPath,
      worktreePath,
      branch,
      startPoint: options.startPoint,
      defaultBranch: options.defaultBranch,
    });
    created = true;
    await appendRunLog(logPath, { event: "worktree_created", branch, worktreePath, issueKey: issue.key });

    const prompt = await buildPrompt(issue, worktreePath);
    await writeFile(join(evidenceDir, "tirion-prompt.txt"), `${redactSecrets(prompt)}\n`, "utf8");

    const runner = options.runner ?? runRealTirionFix;
    const tirion = await runner({
      executable: config.tirionPath,
      worktreePath,
      prompt,
      evidenceDir,
      timeoutSeconds: options.timeoutSeconds ?? 420,
      provider: config.tirionBuildProvider,
      model: config.tirionBuildModel,
    });
    toolCalls = tirion.evidence.toolCalls;
    await writeFile(
      join(evidenceDir, "tool-events.json"),
      `${redactSecrets(JSON.stringify(tirion.evidence, null, 2))}\n`,
      "utf8",
    );
    const tirionError = tirion.error ? redactSecrets(tirion.error) : null;
    await appendRunLog(logPath, {
      event: "tirion_finished",
      issueKey: issue.key,
      exitCode: tirion.exitCode,
      timedOut: tirion.timedOut,
      toolCalls: tirion.evidence.toolCalls,
      error: tirionError,
    });

    if (tirion.timedOut) {
      throw new Error(tirionError ? `Tirion timed out. ${tirionError}` : "Tirion timed out.");
    }
    if (tirion.exitCode !== 0) {
      throw new Error(
        tirionError ? `Tirion exited ${tirion.exitCode}. ${tirionError}` : `Tirion exited ${tirion.exitCode}.`,
      );
    }
    assertGenuineFixEvidence(
      tirion.evidence,
      tirion.resultToolCalls,
      options.maxToolCalls ?? 40,
      issue.filePath,
    );

    files = await changedFiles(worktreePath);
    if (files.length === 0) {
      throw new Error("Tirion made tool calls but no source file changed.");
    }
    for (const file of files) {
      assertInsideWorktree(worktreePath, file);
    }
    if (issue.filePath && !files.includes(issue.filePath) && !files.some((file) => file.endsWith(issue.filePath ?? ""))) {
      throw new Error("The changed files do not include the issue file.");
    }

    testsStarted = true;
    const relevant = await runRelevantRepositoryTests(worktreePath, issue.filePath);
    await writeFile(join(evidenceDir, "relevant-test-output.txt"), formatTestEvidence(relevant), "utf8");
    if (!relevant.passed) {
      testPassed = false;
      throw new Error(repositoryTestFailureReason(relevant, "fix"));
    }

    const tests = await runRepositoryTests(worktreePath);
    await writeFile(join(evidenceDir, "test-output.txt"), formatTestEvidence(tests), "utf8");
    if (!tests.passed) {
      testPassed = false;
      throw new Error(repositoryTestFailureReason(tests, "fix"));
    }
    testPassed = true;

    const defaultBranchShaAfter = await currentSha(options.repoPath);
    if (defaultBranchShaAfter !== defaultBranchShaBefore) {
      throw new Error("Default branch SHA changed during the fix.");
    }

    const report: FixAttemptReport = {
      started: true,
      status: "succeeded",
      reason: "Tirion investigated, edited files with tool calls, and tests passed.",
      issueKey: issue.key,
      branch,
      worktreePath,
      changedFiles: files,
      testPassed,
      toolCalls: tirion.evidence.toolCalls,
      defaultBranchShaBefore,
      defaultBranchShaAfter,
      evidenceDir,
    };
    await appendRunLog(logPath, { event: "fix_succeeded", issueKey: issue.key, files });
    await writeReport(paths, report);
    return report;
  } catch (error) {
    if (created) {
      await removeIsolatedWorktree({
        repo: options.repoPath,
        worktreePath,
        branch,
        defaultBranch: options.defaultBranch,
      });
    }
    const report: FixAttemptReport = {
      started: true,
      status: "failed",
      reason: redactSecrets(error instanceof Error ? error.message : String(error)),
      issueKey: issue.key,
      branch,
      worktreePath: null,
      changedFiles: files,
      testPassed: testsStarted ? testPassed : null,
      toolCalls,
      defaultBranchShaBefore,
      defaultBranchShaAfter: await currentSha(options.repoPath),
      evidenceDir,
    };
    await appendRunLog(logPath, {
      event: "fix_failed",
      issueKey: issue.key,
      reason: report.reason,
      testPassed: report.testPassed,
    });
    await writeReport(paths, report);
    return report;
  }
}

async function writeReport(paths: RedlinePaths, report: FixAttemptReport): Promise<void> {
  await mkdir(paths.evidence, { recursive: true });
  await writeFile(
    join(paths.evidence, "phase-2c-fix-report.json"),
    `${redactSecrets(JSON.stringify(report, null, 2))}\n`,
    "utf8",
  );
}
