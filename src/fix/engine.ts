import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  assertIsolatedBranch,
  changedFiles,
  createIsolatedWorktree,
  currentSha,
  removeIsolatedWorktree,
} from "../adapters/git.js";
import {
  cleanupOwnedProcesses,
  type ProcessCleanupResult,
  type TrackedProcess,
} from "../adapters/process-tree.js";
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
import { loadBoundEvidence, type EvidenceIdentity } from "./evidence-identity.js";
import { assertGenuineFixEvidence, type TirionExecutionEvidence } from "./tools.js";
import {
  DEFAULT_TIRION_TIMEOUT_SECONDS,
  runRealTirionFix,
  type TirionFixRunner,
} from "./tirion-runner.js";
import {
  assertOwnedWorktree,
  readWorktreeOwner,
  worktreeLocation,
  writeWorktreeOwner,
  type WorktreeOwner,
} from "./worktree-owner.js";

export interface FixEngineOptions {
  readonly repoPath: string;
  readonly defaultBranch: string;
  readonly startPoint: string;
  readonly worktreeRoot: string;
  readonly workflowId: string;
  readonly timeoutSeconds?: number;
  readonly maxToolCalls?: number;
  readonly runner?: TirionFixRunner;
  readonly cleanupProcesses?: (input: {
    readonly rootPid: number | null;
    readonly persisted: readonly TrackedProcess[];
  }) => Promise<ProcessCleanupResult>;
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
  readonly workflowId?: string | null;
  readonly attemptId?: string | null;
  readonly baseSha?: string | null;
}

const DISPOSABLE_REPOS = ["redline-phase15-sonar", "redline-phase1-probe-20261218193744"];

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

function identityFor(
  options: FixEngineOptions,
  issueKey: string,
  worktreePath: string,
  attemptId: string,
  baseSha: string,
): EvidenceIdentity {
  return {
    workflowId: options.workflowId,
    issueKey,
    worktreePath,
    attemptId,
    baseSha,
    repoPath: options.repoPath,
  };
}

async function writeBoundEvidence(
  evidenceDir: string,
  identity: EvidenceIdentity,
  evidence: TirionExecutionEvidence,
  trackedProcesses: readonly TrackedProcess[],
): Promise<void> {
  await writeFile(join(evidenceDir, "identity.json"), `${JSON.stringify(identity, null, 2)}\n`, "utf8");
  await writeFile(
    join(evidenceDir, "tool-events.json"),
    `${redactSecrets(JSON.stringify(evidence, null, 2))}\n`,
    "utf8",
  );
  await writeFile(
    join(evidenceDir, "process-tree.json"),
    `${JSON.stringify({ trackedProcesses }, null, 2)}\n`,
    "utf8",
  );
}

export async function runFixEngine(
  config: RedlineConfig,
  paths: RedlinePaths,
  scan: ScanReport,
  options: FixEngineOptions,
): Promise<FixAttemptReport> {
  assertProductionFixTarget(options.repoPath);
  if (!options.workflowId) {
    throw new Error("A workflow ID is required before creating or reusing a fix worktree.");
  }
  const defaultBranchShaBefore = await currentSha(options.repoPath);
  const logPath = join(paths.runs, `phase2c-${Date.now()}.jsonl`);
  await appendRunLog(logPath, {
    event: "fix_start",
    repository: intendedRepository(config),
    projectKey: scan.projectKey,
    eligible: scan.eligibleForPhase2C,
    workflowId: options.workflowId,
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
      workflowId: options.workflowId,
      attemptId: null,
      baseSha: defaultBranchShaBefore,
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
      workflowId: options.workflowId,
      attemptId: null,
      baseSha: defaultBranchShaBefore,
    };
    await appendRunLog(logPath, { event: "fix_rejected", issueKey: issue.key, reason: report.reason });
    await writeReport(paths, report);
    return report;
  }

  const location = worktreeLocation(options.worktreeRoot, options.workflowId, issue.key);
  assertIsolatedBranch(location.branch, options.defaultBranch);
  const attemptId = `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  const evidenceDir = join(paths.evidence, `phase2c-${options.workflowId}-${issue.key}-${attemptId}`);
  await mkdir(dirname(location.worktreePath), { recursive: true });
  await mkdir(evidenceDir, { recursive: true });

  let created = false;
  let retainedEdit = false;
  let timedOut = false;
  let interruptedAfterEdit = false;
  let toolCalls = 0;
  let testsStarted = false;
  let testPassed: boolean | null = null;
  let files: readonly string[] = [];
  let preserveWorktree = false;
  let owner: WorktreeOwner | null = null;
  const cleanup = options.cleanupProcesses ?? ((input) => cleanupOwnedProcesses(input));

  const reportBase = {
    issueKey: issue.key,
    branch: location.branch,
    workflowId: options.workflowId,
    attemptId,
    baseSha: defaultBranchShaBefore,
  };

  try {
    if (await exists(location.worktreePath)) {
      owner = await readWorktreeOwner(location.ownerPath);
      if (!owner) {
        throw new Error("Refusing to adopt an unexpected or unowned worktree.");
      }
      await assertOwnedWorktree({
        repoPath: options.repoPath,
        location,
        owner,
        defaultBranch: options.defaultBranch,
      });
      const existing = await changedFiles(location.worktreePath).catch(() => []);
      if (existing.length > 0) {
        retainedEdit = true;
        created = true;
        preserveWorktree = true;
        files = existing;
        await appendRunLog(logPath, {
          event: "edited_worktree_retained",
          branch: location.branch,
          worktreePath: location.worktreePath,
          workflowId: options.workflowId,
          files: existing,
        });
      } else {
        await removeIsolatedWorktree({
          repo: options.repoPath,
          worktreePath: location.worktreePath,
          branch: location.branch,
          defaultBranch: options.defaultBranch,
        });
        await rm(location.ownerPath, { force: true });
        await appendRunLog(logPath, {
          event: "abandoned_worktree_removed",
          branch: location.branch,
          worktreePath: location.worktreePath,
        });
      }
    } else if (await exists(location.ownerPath)) {
      const staleOwner = await readWorktreeOwner(location.ownerPath);
      if (
        !staleOwner ||
        staleOwner.workflowId !== options.workflowId ||
        staleOwner.issueKey !== issue.key
      ) {
        throw new Error("Refusing to continue because an ownership record exists without its worktree.");
      }
      await rm(location.ownerPath, { force: true });
    }

    let evidence: TirionExecutionEvidence;
    let resultToolCalls = 0;
    let tirionError: string | null = null;
    let trackedProcesses: readonly TrackedProcess[] = owner?.trackedProcesses ?? [];

    if (!retainedEdit) {
      const createdTree = await createIsolatedWorktree({
        repo: options.repoPath,
        worktreePath: location.worktreePath,
        branch: location.branch,
        startPoint: options.startPoint,
        defaultBranch: options.defaultBranch,
      });
      created = true;
      owner = {
        workflowId: options.workflowId,
        issueKey: issue.key,
        repoPath: options.repoPath,
        branch: location.branch,
        worktreePath: location.worktreePath,
        baseSha: createdTree.startSha,
        lastAttemptId: attemptId,
        lastEvidenceDir: evidenceDir,
        trackedProcesses: [],
      };
      await writeWorktreeOwner(location.ownerPath, owner);
      await appendRunLog(logPath, {
        event: "worktree_created",
        branch: location.branch,
        worktreePath: location.worktreePath,
        issueKey: issue.key,
        workflowId: options.workflowId,
      });

      const prompt = await buildPrompt(issue, location.worktreePath);
      await writeFile(join(evidenceDir, "tirion-prompt.txt"), `${redactSecrets(prompt)}\n`, "utf8");

      const runner = options.runner ?? runRealTirionFix;
      const tirion = await runner({
        executable: config.tirionPath,
        worktreePath: location.worktreePath,
        prompt,
        evidenceDir,
        timeoutSeconds: options.timeoutSeconds ?? DEFAULT_TIRION_TIMEOUT_SECONDS,
        provider: config.tirionBuildProvider,
        model: config.tirionBuildModel,
      });
      trackedProcesses = tirion.trackedProcesses ?? [];
      const processCleanup = await cleanup({
        rootPid: tirion.processId ?? null,
        persisted: trackedProcesses,
      });
      trackedProcesses = processCleanup.tracked.length > 0 ? processCleanup.tracked : trackedProcesses;
      owner = { ...owner, trackedProcesses, lastAttemptId: attemptId, lastEvidenceDir: evidenceDir };
      await writeWorktreeOwner(location.ownerPath, owner);
      toolCalls = tirion.evidence.toolCalls;
      evidence = tirion.evidence;
      resultToolCalls = tirion.resultToolCalls;
      timedOut = tirion.timedOut;
      tirionError = tirion.error ? redactSecrets(tirion.error) : null;
      await writeBoundEvidence(
        evidenceDir,
        identityFor(options, issue.key, location.worktreePath, attemptId, owner.baseSha),
        tirion.evidence,
        trackedProcesses,
      );
      if (!processCleanup.verified || tirion.cleanupVerified === false) {
        throw new Error(
          processCleanup.reason ?? "Tirion process cleanup could not be verified. Repository tests were not started.",
        );
      }
      await appendRunLog(logPath, {
        event: "tirion_finished",
        issueKey: issue.key,
        exitCode: tirion.exitCode,
        timedOut: tirion.timedOut,
        toolCalls: tirion.evidence.toolCalls,
        error: tirionError,
      });

      files = await changedFiles(location.worktreePath);
      if (files.length > 0) {
        preserveWorktree = true;
      }

      if (tirion.timedOut && files.length === 0) {
        throw new Error(tirionError ? `Tirion timed out. ${tirionError}` : "Tirion timed out.");
      }
      if (!tirion.timedOut && tirion.exitCode !== 0) {
        interruptedAfterEdit = files.length > 0;
        throw new Error(
          tirionError ? `Tirion exited ${tirion.exitCode}. ${tirionError}` : `Tirion exited ${tirion.exitCode}.`,
        );
      }
    } else {
      if (!owner?.lastEvidenceDir || !owner.lastAttemptId) {
        throw new Error("An edited worktree was retained, but no bound prior evidence identity was found.");
      }
      const priorEvidenceDir = owner.lastEvidenceDir;
      const priorAttemptId = owner.lastAttemptId;
      const priorBaseSha = owner.baseSha;
      const processCleanup = await cleanup({
        rootPid: null,
        persisted: owner.trackedProcesses,
      });
      trackedProcesses = processCleanup.tracked;
      owner = { ...owner, trackedProcesses };
      await writeWorktreeOwner(location.ownerPath, owner);
      if (!processCleanup.verified) {
        throw new Error(
          processCleanup.reason ?? "Retained-worktree process cleanup could not be verified. Repository tests were not started.",
        );
      }
      evidence = await loadBoundEvidence(priorEvidenceDir, {
        workflowId: options.workflowId,
        issueKey: issue.key,
        worktreePath: location.worktreePath,
        attemptId: priorAttemptId,
        baseSha: priorBaseSha,
        repoPath: options.repoPath,
      });
      resultToolCalls = evidence.toolCalls;
      toolCalls = evidence.toolCalls;
      await writeBoundEvidence(
        evidenceDir,
        identityFor(options, issue.key, location.worktreePath, attemptId, owner.baseSha),
        evidence,
        trackedProcesses,
      );
      owner = { ...owner, lastAttemptId: attemptId, lastEvidenceDir: evidenceDir, trackedProcesses };
      await writeWorktreeOwner(location.ownerPath, owner);
    }

    assertGenuineFixEvidence(evidence, resultToolCalls, options.maxToolCalls ?? 40, issue.filePath);

    if (files.length === 0) {
      files = await changedFiles(location.worktreePath);
    }
    if (files.length === 0) {
      throw new Error("Tirion made tool calls but no source file changed.");
    }
    preserveWorktree = true;
    for (const file of files) {
      assertInsideWorktree(location.worktreePath, file);
    }
    if (issue.filePath && !files.includes(issue.filePath) && !files.some((file) => file.endsWith(issue.filePath ?? ""))) {
      throw new Error("The changed files do not include the issue file.");
    }

    const preTestCleanup = await cleanup({
      rootPid: null,
      persisted: trackedProcesses,
    });
    if (!preTestCleanup.verified) {
      throw new Error(
        preTestCleanup.reason ?? "Process cleanup could not be verified before repository tests.",
      );
    }

    testsStarted = true;
    const relevant = await runRelevantRepositoryTests(location.worktreePath, issue.filePath);
    await writeFile(join(evidenceDir, "relevant-test-output.txt"), formatTestEvidence(relevant), "utf8");
    if (!relevant.passed) {
      testPassed = false;
      throw new Error(repositoryTestFailureReason(relevant, "fix"));
    }

    const tests = await runRepositoryTests(location.worktreePath);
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
      reason: timedOut
        ? "Tirion timed out after editing files. The retained worktree passed repository tests."
        : retainedEdit
          ? "The owned retained worktree passed repository tests."
          : "Tirion investigated, edited files with tool calls, and tests passed.",
      ...reportBase,
      worktreePath: location.worktreePath,
      changedFiles: files,
      testPassed,
      toolCalls,
      defaultBranchShaBefore,
      defaultBranchShaAfter,
      evidenceDir,
    };
    await appendRunLog(logPath, { event: "fix_succeeded", issueKey: issue.key, files, timedOut });
    await writeReport(paths, report);
    return report;
  } catch (error) {
    if (created && (await exists(location.worktreePath))) {
      const latest = await changedFiles(location.worktreePath).catch(() => files);
      if (latest.length > 0) {
        files = latest;
        preserveWorktree = true;
      }
    }
    const keepEditedWorktree =
      files.length > 0 && (timedOut || retainedEdit || interruptedAfterEdit || (preserveWorktree && testsStarted === false));
    if (created && !keepEditedWorktree && owner) {
      await removeIsolatedWorktree({
        repo: options.repoPath,
        worktreePath: location.worktreePath,
        branch: location.branch,
        defaultBranch: options.defaultBranch,
      });
      await rm(location.ownerPath, { force: true });
    }
    const report: FixAttemptReport = {
      started: true,
      status: "failed",
      reason: redactSecrets(error instanceof Error ? error.message : String(error)),
      ...reportBase,
      worktreePath: keepEditedWorktree ? location.worktreePath : null,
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
      changedFiles: report.changedFiles,
      worktreePath: report.worktreePath,
    });
    await writeReport(paths, report);
    return report;
  }
}

async function writeReport(paths: RedlinePaths, report: FixAttemptReport): Promise<void> {
  await mkdir(paths.evidence, { recursive: true });
  const body = `${redactSecrets(JSON.stringify(report, null, 2))}\n`;
  if (report.evidenceDir) {
    await mkdir(report.evidenceDir, { recursive: true });
    await writeFile(join(report.evidenceDir, "fix-report.json"), body, "utf8");
  }
  await writeFile(join(paths.evidence, "phase-2c-fix-report.json"), body, "utf8");
}
