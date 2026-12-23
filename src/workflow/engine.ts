import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  FileOmegaDurableTaskJournalStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  echoModel,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent,
} from "@future-agi/omega-core";
import { SonarClient } from "../adapters/sonar.js";
import { GitHubClient } from "../adapters/github.js";
import { createCheckpointSaver, readSavedCheckpoint } from "../checkpoint-file.js";
import { intendedRepository, type RedlineConfig } from "../config.js";
import { runFixEngine, type FixAttemptReport } from "../fix/engine.js";
import { issueFixBranch } from "../fix/worktree-owner.js";
import { appendRunLog, redactJsonValue, redactSecrets, serializeRedactedJson } from "../log.js";
import type { RedlinePaths } from "../paths.js";
import { runProposalEngine } from "../propose/engine.js";
import type { ProposalReport } from "../propose/types.js";
import { scanProductionProject, writeScanReport } from "../scan/scanner.js";
import type { ScanReport, ScannedIssue } from "../scan/types.js";
import type { JsonValue } from "@future-agi/omega-core";
import { acquireLock, assertLockOwnedByWorkflow, releaseLock } from "./lock.js";
import {
  addIssueFailure,
  readIssueProcessingState,
  updateIssueProcessingState,
  type IssueProcessingRecord,
} from "./issue-state.js";
import { isRetryableFixFailure, isTransientFailure, withBoundedRetry } from "./retry.js";
import {
  activeWorkflowPath,
  createWorkflowState,
  readWorkflowState,
  workflowStatePath,
  writeWorkflowState,
  type WorkflowStage,
  type WorkflowState,
} from "./state.js";

export interface ShiftOperations {
  scan(): Promise<ScanReport>;
  fix(scan: ScanReport): Promise<FixAttemptReport>;
  propose(scan: ScanReport, fix: FixAttemptReport): Promise<ProposalReport>;
  findOpenPullRequest(branch: string): Promise<{ readonly htmlUrl: string } | undefined>;
}

export interface ShiftRuntime {
  readonly config: RedlineConfig;
  readonly paths: RedlinePaths;
  readonly repoPath: string;
  readonly operations?: ShiftOperations;
  readonly hangDuringFix?: boolean;
}

function emptyFix(): FixAttemptReport {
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

async function recordIssueFailure(
  runtime: ShiftRuntime,
  issueKey: string,
  attemptId: string,
  reason: string,
): Promise<void> {
  await updateIssueRecord(runtime, issueKey, (previous) =>
    addIssueFailure(previous, attemptId, issueFixBranch(issueKey), redactSecrets(reason)),
  );
}

export function createLiveOperations(runtime: ShiftRuntime, workflowId: string): ShiftOperations {
  const github = new GitHubClient(runtime.config.githubToken);
  let openPullRequests: ReturnType<typeof github.listOpenPullRequests> | undefined;
  return {
    async scan() {
      const client = new SonarClient(runtime.config.sonarHostUrl, runtime.config.sonarToken);
      const report = await scanProductionProject(runtime.config, client);
      await writeScanReport(runtime.paths, report);
      return report;
    },
    async fix(scan) {
      return runFixEngine(runtime.config, runtime.paths, scan, {
        repoPath: runtime.repoPath,
        defaultBranch: "main",
        startPoint: "HEAD",
        worktreeRoot: join(runtime.paths.omega, "worktrees"),
        workflowId,
      });
    },
    async propose(scan, fix) {
      return runProposalEngine(runtime.config, runtime.paths, {
        repoPath: runtime.repoPath,
        defaultBranch: "main",
        scan,
        fix,
      });
    },
    async findOpenPullRequest(branch) {
      openPullRequests ??= github.listOpenPullRequests(runtime.config.githubOwner, runtime.config.githubRepo);
      const existing = (await openPullRequests).find((pull) => pull.headRef === branch);
      return existing ? { htmlUrl: existing.htmlUrl } : undefined;
    },
  };
}

async function updateIssueRecord(
  runtime: ShiftRuntime,
  issueKey: string,
  update: (record: IssueProcessingRecord | undefined) => IssueProcessingRecord,
): Promise<IssueProcessingRecord> {
  const state = await updateIssueProcessingState(
    runtime.paths.workflows,
    intendedRepository(runtime.config),
    runtime.config.sonarProjectKey,
    (current) => ({
      ...current,
      issues: {
        ...current.issues,
        [issueKey]: update(current.issues[issueKey]),
      },
    }),
  );
  return state.issues[issueKey] as IssueProcessingRecord;
}

function emptyIssueRecord(): IssueProcessingRecord {
  return {
    status: "failed",
    failures: 0,
    failedAttemptIds: [],
    branch: null,
    pullRequestUrl: null,
    lastError: null,
  };
}

async function persist(
  runtime: ShiftRuntime,
  state: WorkflowState,
  patch: Partial<WorkflowState>,
): Promise<WorkflowState> {
  const next = await writeWorkflowState(workflowStatePath(runtime.paths.workflows, state.workflowId), {
    ...state,
    ...patch,
    ownerPid: process.pid,
  });
  await writeWorkflowState(activeWorkflowPath(runtime.paths.workflows), next);
  return next;
}

export function shiftPaths(paths: RedlinePaths, workflowId: string) {
  return {
    checkpoint: join(paths.checkpoints, `${workflowId}.json`),
    journal: join(paths.journals, `${workflowId}.jsonl`),
    log: join(paths.runs, `${workflowId}.jsonl`),
    state: workflowStatePath(paths.workflows, workflowId),
    scan: join(paths.workflows, `${workflowId}-scan.json`),
    fix: join(paths.workflows, `${workflowId}-fix.json`),
    proposal: join(paths.workflows, `${workflowId}-proposal.json`),
  };
}

async function writeArtifact(filePath: string, value: unknown): Promise<void> {
  const safe = safeWorkflowPayload(value);
  await mkdir(join(filePath, ".."), { recursive: true, mode: 0o700 });
  await writeFile(filePath, serializeRedactedJson(safe) + "\n", { encoding: "utf8", mode: 0o600 });
}

async function readArtifact<T>(filePath: string): Promise<T> {
  return JSON.parse(await readFile(filePath, "utf8")) as T;
}

// Reports also participate in recovery. Refuse to persist a changed identity.
const identityFields = new Set(["key", "issueKey", "workflowId", "shiftId", "attemptId", "baseSha",
  "commitSha", "analysisId", "branch", "filePath", "repoPath", "worktreePath", "repository",
  "projectKey", "pullRequestUrl"]);
function assertUnchangedIdentities(original: unknown, safe: unknown): void {
  if (Array.isArray(original) && Array.isArray(safe)) {
    original.forEach((item, index) => assertUnchangedIdentities(item, safe[index]));
  } else if (original && safe && typeof original === "object" && typeof safe === "object") {
    const before = original as Record<string, unknown>;
    const after = safe as Record<string, unknown>;
    for (const [key, item] of Object.entries(before)) {
      if (identityFields.has(key) && JSON.stringify(item) !== JSON.stringify(after[key])) {
        throw new Error("Sensitive recovery identity cannot be persisted.");
      }
      assertUnchangedIdentities(item, after[key]);
    }
  }
}
function safeWorkflowPayload(value: unknown): JsonValue {
  const original = JSON.parse(JSON.stringify(value)) as unknown;
  const safe = redactJsonValue(original);
  assertUnchangedIdentities(original, safe);
  return safe as JsonValue;
}
function asJson(value: unknown): JsonValue {
  return safeWorkflowPayload(value);
}
async function runPrivateTool<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new Error(redactSecrets(error instanceof Error ? error.message : String(error)));
  }
}

function stageRetry(runtime: ShiftRuntime) {
  return {
    attempts: runtime.config.retryAttempts,
    backoffMs: 250,
  };
}

function workflowSucceeded(state: WorkflowState, runStatus: string): boolean {
  if (runStatus !== "succeeded" || state.scanStatus !== "success") {
    return false;
  }
  if (state.fixStatus === "failed" || state.fixStatus === "rejected") {
    return false;
  }
  if (state.proposalStatus === "failed" || state.proposalStatus === "rejected") {
    return false;
  }
  return true;
}

async function persistWorkflowOutcome(
  runtime: ShiftRuntime,
  statePath: string,
  runStatus: string,
  failureMessage: string,
): Promise<{ state: WorkflowState; succeeded: boolean }> {
  const state = await readWorkflowState(statePath);
  const succeeded = workflowSucceeded(state, runStatus);
  const persisted = await persist(runtime, state, {
    stage: succeeded ? "finished" : state.stage,
    status: succeeded ? "succeeded" : "failed",
    completedStages: succeeded
      ? [...new Set([...state.completedStages, "report" as WorkflowStage, "finished" as WorkflowStage])]
      : state.completedStages,
    failure: succeeded ? null : state.failure ?? failureMessage,
  });
  return { state: persisted, succeeded };
}

export function buildShiftWorkflow(runtime: ShiftRuntime, workflowId: string, journalSafeOps: ShiftOperations) {
  const files = shiftPaths(runtime.paths, workflowId);
  let statePromise = readWorkflowState(files.state).catch(() =>
    createWorkflowState({
      workflowId,
      shiftId: workflowId,
      repository: intendedRepository(runtime.config),
      projectKey: runtime.config.sonarProjectKey,
    }),
  );

  const scanTool = tool({
    name: "redline_scan",
    description: "Scan the production SonarQube project.",
    inputSchema: { workflowId: "string" },
    execute: () => runPrivateTool(async () => {
      let state = await statePromise;
      const report = await withBoundedRetry(async () => {
        const next = await journalSafeOps.scan();
        if (next.scannerStatus !== "success") {
          throw new Error(next.error ?? "SonarQube analysis is unavailable.");
        }
        return next;
      }, {
        ...stageRetry(runtime),
        onAttempt: async (attempt, error) => {
          state = await persist(runtime, state, {
            attempts: { ...state.attempts, scan: attempt },
            failure: redactSecrets(error instanceof Error ? error.message : String(error)),
          });
        },
      });
      const repository = intendedRepository(runtime.config);
      const ledger = await readIssueProcessingState(
        runtime.paths.workflows,
        repository,
        runtime.config.sonarProjectKey,
      );
      let issue: ScannedIssue | null = null;
      for (const candidate of report.issues.filter((item) => item.eligibleForPhase2C)) {
        const record = ledger.issues[candidate.key];
        if (record?.status === "pr_open") {
          continue;
        }
        if (record?.status === "in_progress") {
          throw new Error(`Issue ${candidate.key} is already in progress; refusing duplicate processing.`);
        }
        if ((record?.failures ?? 0) >= runtime.config.maxCorrectionAttempts) {
          continue;
        }
        const branch = issueFixBranch(candidate.key);
        const existing = await journalSafeOps.findOpenPullRequest(branch);
        if (existing) {
          if (!existing.htmlUrl.trim()) {
            throw new Error("The existing pull request could not be verified.");
          }
          await updateIssueRecord(runtime, candidate.key, () => ({
            status: "pr_open",
            failures: record?.failures ?? 0,
            failedAttemptIds: record?.failedAttemptIds ?? [],
            branch,
            pullRequestUrl: existing.htmlUrl,
            lastError: null,
          }));
          continue;
        }
        issue = candidate;
        break;
      }
      await writeArtifact(files.scan, report);
      state = await persist(runtime, state, {
        stage: "select",
        scanStatus: report.scannerStatus,
        analysisId: report.analysisId,
        issueKey: issue?.key ?? null,
        completedStages: [...new Set([...state.completedStages, "scan" as WorkflowStage])],
        failure: report.error,
      });
      statePromise = Promise.resolve(state);
      if (issue) {
        await acquireLock(runtime.paths.locks, `issue-${issue.key}`, workflowId);
        await updateIssueRecord(runtime, issue.key, (previous) => {
          const record = previous ?? emptyIssueRecord();
          if (record.status === "in_progress" || record.status === "pr_open") {
            throw new Error(`Issue ${issue.key} was claimed by another workflow during selection.`);
          }
          if (record.failures >= runtime.config.maxCorrectionAttempts) {
            throw new Error(`Issue ${issue.key} reached its correction failure limit during selection.`);
          }
          return {
            ...record,
            status: "in_progress",
            branch: issueFixBranch(issue.key),
            pullRequestUrl: null,
            lastError: null,
          };
        });
      }
      await appendRunLog(files.log, {
        event: "stage_complete",
        stage: "scan",
        workflowId,
        issueKey: issue?.key ?? null,
        totalIssues: report.totalIssues,
      });
      return asJson(report);
    }),
  });

  const fixTool = tool({
    name: "redline_fix",
    description: "Run a Phase 2C fix only when the scan found an eligible issue.",
    inputSchema: { workflowId: "string" },
    execute: () => runPrivateTool(async () => {
      let state = await statePromise;
      if (state.completedStages.includes("fix") && state.fixStatus === "succeeded") {
        return asJson({ reused: true, status: state.fixStatus, issueKey: state.issueKey });
      }
      const scan = await readArtifact<ScanReport>(files.scan);
      if (!state.issueKey) {
        state = await persist(runtime, state, {
          stage: "propose",
          fixStatus: "no_eligible_issue",
          completedStages: [...new Set([...state.completedStages, "select" as WorkflowStage, "fix" as WorkflowStage])],
        });
        statePromise = Promise.resolve(state);
        return asJson(emptyFix());
      }
      const selectedIssue = scan.issues.find((item) => item.key === state.issueKey && item.eligibleForPhase2C);
      if (!selectedIssue) {
        throw new Error("The selected issue is missing from the successful scan report.");
      }
      const selectedScan: ScanReport = {
        ...scan,
        issues: [selectedIssue],
        eligibleForPhase2C: true,
      };
      await assertLockOwnedByWorkflow(runtime.paths.locks, `issue-${state.issueKey}`, workflowId);
      const issueRecord = (await readIssueProcessingState(
        runtime.paths.workflows,
        intendedRepository(runtime.config),
        runtime.config.sonarProjectKey,
      )).issues[state.issueKey];
      if (issueRecord?.status === "pr_open") {
        throw new Error("The selected issue already has an open pull request.");
      }
      const remainingFailures = runtime.config.maxCorrectionAttempts - (issueRecord?.failures ?? 0);
      if (remainingFailures <= 0) {
        throw new Error("The selected issue has reached the configured correction failure limit.");
      }
      if (runtime.hangDuringFix) {
        await appendRunLog(files.log, { event: "stage_start", stage: "fix", workflowId });
        await new Promise(() => {
          setInterval(() => undefined, 1_000);
        });
      }
      let activeFixAttemptId = "";
      const fix = await withBoundedRetry(async () => {
        const attemptNumber = (state.attempts.fix ?? 0) + 1;
        activeFixAttemptId = `${workflowId}:fix:${attemptNumber}`;
        state = await persist(runtime, state, {
          attempts: { ...state.attempts, fix: attemptNumber },
        });
        await updateIssueRecord(runtime, state.issueKey as string, (previous) => ({
          ...(previous ?? emptyIssueRecord()),
          status: "in_progress",
          branch: issueFixBranch(state.issueKey as string),
          pullRequestUrl: null,
          lastError: null,
        }));
        const next = await journalSafeOps.fix(selectedScan);
        if (
          next.status === "succeeded" &&
          (next.issueKey !== state.issueKey || next.branch !== issueFixBranch(state.issueKey as string))
        ) {
          throw new Error("The fix result does not match the selected issue's stable branch.");
        }
        if (isRetryableFixFailure(next)) {
          throw new Error(next.reason);
        }
        return next;
      }, {
        ...stageRetry(runtime),
        attempts: Math.min(runtime.config.retryAttempts, remainingFailures),
        onAttempt: async (_attempt, error) => {
          const reason = redactSecrets(error instanceof Error ? error.message : String(error));
          await recordIssueFailure(runtime, state.issueKey as string, activeFixAttemptId, reason);
          state = await persist(runtime, state, {
            failure: reason,
          });
          await appendRunLog(files.log, {
            event: "stage_retry",
            stage: "fix",
            workflowId,
            attempt: _attempt,
            reason,
          });
        },
      });
      if (fix.status === "failed" || fix.status === "rejected" || fix.status === "no_eligible_issue") {
        await recordIssueFailure(runtime, state.issueKey, activeFixAttemptId, fix.reason);
      } else if (fix.status === "succeeded") {
        await updateIssueRecord(runtime, state.issueKey, (previous) => ({
          ...(previous ?? emptyIssueRecord()),
          status: "fix_succeeded",
          branch: fix.branch,
          pullRequestUrl: null,
          lastError: null,
        }));
      }
      await writeArtifact(files.fix, fix);
      state = await persist(runtime, state, {
        stage: "propose",
        issueKey: fix.issueKey ?? state.issueKey,
        branch: fix.branch ?? (state.issueKey ? issueFixBranch(state.issueKey) : null),
        fixStatus: fix.status,
        completedStages: [...new Set([...state.completedStages, "select" as WorkflowStage, "fix" as WorkflowStage])],
        failure: fix.status === "succeeded" ? null : fix.reason,
      });
      statePromise = Promise.resolve(state);
      await appendRunLog(files.log, {
        event: "stage_complete",
        stage: "fix",
        workflowId,
        status: fix.status,
        issueKey: fix.issueKey,
        reason: fix.status === "succeeded" ? null : redactSecrets(fix.reason),
        testPassed: fix.testPassed,
      });
      if (fix.status === "failed" || fix.status === "rejected" || fix.status === "no_eligible_issue") {
        throw new Error(fix.reason);
      }
      return asJson(fix);
    }),
  });

  const proposeTool = tool({
    name: "redline_propose",
    description: "Validate a successful fix and open an unmerged pull request.",
    inputSchema: { workflowId: "string" },
    execute: () => runPrivateTool(async () => {
      let state = await statePromise;
      if (state.completedStages.includes("propose") && state.pullRequestUrl) {
        return asJson({ reused: true, pullRequestUrl: state.pullRequestUrl });
      }
      const scan = await readArtifact<ScanReport>(files.scan);
      if (!state.issueKey || !scan.eligibleForPhase2C || state.fixStatus !== "succeeded") {
        const skipped: ProposalReport = {
          started: false,
          status: "no_eligible_issue",
          reason: "No successful eligible fix is available for proposal.",
          issueKey: state.issueKey,
          branch: null,
          commitSha: null,
          analysisId: null,
          qualityGate: null,
          issueResolved: null,
          newBlockingIssues: [],
          testsPassed: null,
          githubWriteAccess: null,
          pullRequestUrl: null,
          pullRequestCreated: false,
          defaultBranchShaBefore: "",
          defaultBranchShaAfter: "",
          mocked: false,
        };
        await writeArtifact(files.proposal, skipped);
        state = await persist(runtime, state, {
          stage: "report",
          proposalStatus: skipped.status,
          pullRequestUrl: skipped.pullRequestUrl,
          completedStages: [...new Set([...state.completedStages, "propose" as WorkflowStage])],
        });
        statePromise = Promise.resolve(state);
        return asJson(skipped);
      }
      const fix = await readArtifact<FixAttemptReport>(files.fix);
      await assertLockOwnedByWorkflow(runtime.paths.locks, `issue-${state.issueKey}`, workflowId);
      const issueRecord = (await readIssueProcessingState(
        runtime.paths.workflows,
        intendedRepository(runtime.config),
        runtime.config.sonarProjectKey,
      )).issues[state.issueKey];
      if (issueRecord?.status === "pr_open") {
        throw new Error("The selected issue already has an open pull request.");
      }
      const remainingFailures = runtime.config.maxCorrectionAttempts - (issueRecord?.failures ?? 0);
      if (remainingFailures <= 0) {
        throw new Error("The selected issue has reached the configured correction failure limit.");
      }
      let activeProposalAttemptId = "";
      const proposal = await withBoundedRetry(async () => {
        const attemptNumber = (state.attempts.propose ?? 0) + 1;
        activeProposalAttemptId = `${workflowId}:propose:${attemptNumber}`;
        state = await persist(runtime, state, {
          attempts: { ...state.attempts, propose: attemptNumber },
        });
        await updateIssueRecord(runtime, state.issueKey as string, (previous) => ({
          ...(previous ?? emptyIssueRecord()),
          status: "fix_succeeded",
          branch: issueFixBranch(state.issueKey as string),
          pullRequestUrl: null,
          lastError: null,
        }));
        const next = await journalSafeOps.propose(scan, fix);
        if (next.status === "failed" && isTransientFailure(next.reason)) {
          throw new Error(next.reason);
        }
        return next;
      }, {
        ...stageRetry(runtime),
        attempts: Math.min(runtime.config.retryAttempts, remainingFailures),
        onAttempt: async (_attempt, error) => {
          const reason = redactSecrets(error instanceof Error ? error.message : String(error));
          await recordIssueFailure(runtime, state.issueKey as string, activeProposalAttemptId, reason);
          state = await persist(runtime, state, {
            failure: reason,
          });
        },
      });
      if (
        proposal.status === "succeeded" &&
        (!state.issueKey ||
          proposal.issueKey !== state.issueKey ||
          proposal.branch !== issueFixBranch(state.issueKey) ||
          !proposal.pullRequestUrl)
      ) {
        await recordIssueFailure(
          runtime,
          state.issueKey,
          activeProposalAttemptId,
          "Successful proposal omitted its verified pull request identity.",
        );
        throw new Error("The successful proposal is missing its issue, branch, or pull request URL.");
      }
      if (proposal.status === "failed" || proposal.status === "rejected") {
        await recordIssueFailure(runtime, state.issueKey, activeProposalAttemptId, proposal.reason);
      }
      await writeArtifact(files.proposal, proposal);
      state = await persist(runtime, state, {
        stage: "report",
        proposalStatus: proposal.status,
        commitSha: proposal.commitSha,
        analysisId: proposal.analysisId,
        pullRequestUrl: proposal.pullRequestUrl,
        completedStages: [...new Set([...state.completedStages, "propose" as WorkflowStage])],
        failure: proposal.status === "succeeded" || proposal.status === "no_eligible_issue" ? null : proposal.reason,
      });
      if (proposal.status === "succeeded" && state.issueKey && proposal.branch && proposal.pullRequestUrl) {
        await updateIssueRecord(runtime, state.issueKey, (previous) => ({
          ...(previous ?? emptyIssueRecord()),
          status: "pr_open",
          branch: proposal.branch,
          pullRequestUrl: proposal.pullRequestUrl,
          lastError: null,
        }));
      }
      statePromise = Promise.resolve(state);
      await appendRunLog(files.log, {
        event: "stage_complete",
        stage: "propose",
        workflowId,
        status: proposal.status,
        pullRequestUrl: proposal.pullRequestUrl,
      });
      if (proposal.status === "failed" || proposal.status === "rejected") {
        throw new Error(proposal.reason);
      }
      return asJson(proposal);
    }),
  });

  const defined = defineWorkflow({
    id: "redline-shift",
    name: "Redline unattended shift",
    steps: [
      inputStep(),
      toolStep("scan", scanTool, { arguments: { workflowId: "{{input.workflowId}}" } }),
      toolStep("fix", fixTool, { arguments: { workflowId: "{{input.workflowId}}" } }),
      toolStep("propose", proposeTool, { arguments: { workflowId: "{{input.workflowId}}" } }),
      outputStep("final", { inputFrom: "nodes.propose.status" }),
    ],
  });

  return { defined, tools: [scanTool, fixTool, proposeTool], files };
}

export function createShiftRunner(
  runtime: ShiftRuntime,
  workflowId: string,
  operations: ShiftOperations,
  journalRunId = workflowId,
) {
  const built = buildShiftWorkflow(runtime, workflowId, operations);
  const registry = new ToolRegistry();
  for (const definition of built.tools) {
    registry.register(definition);
  }
  const omega = new OmegaRuntime({
    tools: registry,
    providers: new ProviderRegistry().register(echoModel()),
  });
  const saveCheckpoint = createCheckpointSaver(built.files.checkpoint);
  const runner = new AgentWorkflowRunner({
    runtime: omega,
    journal: {
      store: new FileOmegaDurableTaskJournalStore(built.files.journal),
      runId: journalRunId,
    },
    onEvent: async (event: AgentWorkflowStreamEvent) => {
      await saveCheckpoint(event);
      if (event.kind === "workflow.checkpointed" && event.checkpoint) {
        await appendRunLog(built.files.log, {
          event: "checkpoint",
          workflowId,
          phase: event.checkpoint.phase,
          completed: event.checkpoint.completedNodeIds,
          next: event.checkpoint.nextNodeIds,
        });
      }
    },
  });
  return { runner, workflow: built.defined.workflow as AgentWorkflow, files: built.files };
}

export async function startShift(runtime: ShiftRuntime, workflowId: string, operations?: ShiftOperations) {
  await mkdir(runtime.paths.workflows, { recursive: true });
  await mkdir(runtime.paths.runs, { recursive: true });
  const initial = createWorkflowState({
    workflowId,
    shiftId: workflowId,
    repository: intendedRepository(runtime.config),
    projectKey: runtime.config.sonarProjectKey,
  });
  await persist(runtime, initial, {});
  await acquireLock(runtime.paths.locks, "runner", workflowId);
  try {
    const ops = operations ?? runtime.operations ?? createLiveOperations(runtime, workflowId);
    const { runner, workflow, files } = createShiftRunner(runtime, workflowId, ops);
    await appendRunLog(files.log, { event: "shift_start", workflowId, mode: runtime.config.mode });
    try {
      const run = await runner.run(workflow, { input: { workflowId } });
      const { state, succeeded } = await persistWorkflowOutcome(
        runtime,
        files.state,
        run.status,
        "The workflow did not complete successfully.",
      );
      if (state.issueKey) {
        await releaseLock(runtime.paths.locks, `issue-${state.issueKey}`, workflowId);
      }
      if (!succeeded) {
        throw new Error(state.failure ?? "The workflow did not complete successfully.");
      }
      return run;
    } catch (error) {
      const state = await readWorkflowState(files.state).catch(() => initial);
      await persist(runtime, state, {
        status: "failed",
        failure: redactSecrets(error instanceof Error ? error.message : String(error)),
      });
      if (state.issueKey) {
        await releaseLock(runtime.paths.locks, `issue-${state.issueKey}`, workflowId);
      }
      throw error;
    }
  } finally {
    await releaseLock(runtime.paths.locks, "runner", workflowId);
  }
}

function isIndeterminateJournalFailure(run: { status: string; output: unknown }): boolean {
  return (
    run.status === "failed" &&
    typeof run.output === "object" &&
    run.output !== null &&
    "error" in run.output &&
    typeof run.output.error === "string" &&
    run.output.error.includes("external effect is indeterminate")
  );
}

export async function resumeShift(
  runtime: ShiftRuntime,
  workflowId: string,
  checkpoint: AgentWorkflowCheckpoint,
  operations?: ShiftOperations,
) {
  const ops = operations ?? runtime.operations ?? createLiveOperations(runtime, workflowId);
  const files = shiftPaths(runtime.paths, workflowId);
  await acquireLock(runtime.paths.locks, "runner", workflowId);
  try {
    await appendRunLog(files.log, {
      event: "recovered",
      workflowId,
      completed: checkpoint.completedNodeIds,
      next: checkpoint.nextNodeIds,
    });
    try {
      const savedState = await readWorkflowState(files.state);
      if (savedState.issueKey) {
        await acquireLock(runtime.paths.locks, `issue-${savedState.issueKey}`, workflowId);
      }
      const first = createShiftRunner(runtime, workflowId, ops, workflowId);
      let run = await first.runner.resume(first.workflow, { input: { workflowId } }, { checkpoint });
      if (isIndeterminateJournalFailure(run)) {
        await appendRunLog(files.log, {
          event: "journal_indeterminate",
          workflowId,
          next: checkpoint.nextNodeIds,
          action: "resume_with_new_journal_run_id",
        });
        const retry = createShiftRunner(runtime, workflowId, ops, `${workflowId}-retry`);
        run = await retry.runner.resume(retry.workflow, { input: { workflowId } }, { checkpoint });
      }
      const { state, succeeded } = await persistWorkflowOutcome(
        runtime,
        files.state,
        run.status,
        "Recovery did not complete the workflow.",
      );
      if (state.issueKey) {
        await releaseLock(runtime.paths.locks, `issue-${state.issueKey}`, workflowId);
      }
      if (!succeeded) {
        throw new Error(state.failure ?? "Recovery did not complete the workflow.");
      }
      return run;
    } catch (error) {
      const state = await readWorkflowState(files.state).catch(() => null);
      if (state) {
        await persist(runtime, state, {
          status: "failed",
          failure: redactSecrets(error instanceof Error ? error.message : String(error)),
        });
        if (state.issueKey) {
          await releaseLock(runtime.paths.locks, `issue-${state.issueKey}`, workflowId);
        }
      }
      throw error;
    }
  } finally {
    await releaseLock(runtime.paths.locks, "runner", workflowId);
  }
}

export async function writePhase2eReport(paths: RedlinePaths, state: WorkflowState): Promise<string> {
  await mkdir(paths.evidence, { recursive: true });
  const filePath = join(paths.evidence, "phase-2e-workflow-report.json");
  await writeFile(filePath, `${serializeRedactedJson(state)}\n`, { encoding: "utf8", mode: 0o600 });
  return filePath;
}

export { readSavedCheckpoint };
