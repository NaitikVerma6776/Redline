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
import { createCheckpointSaver, readSavedCheckpoint } from "../checkpoint-file.js";
import { intendedRepository, type RedlineConfig } from "../config.js";
import { runFixEngine, type FixAttemptReport } from "../fix/engine.js";
import { appendRunLog, redactSecrets } from "../log.js";
import type { RedlinePaths } from "../paths.js";
import { runProposalEngine } from "../propose/engine.js";
import type { ProposalReport } from "../propose/types.js";
import { scanProductionProject, writeScanReport } from "../scan/scanner.js";
import type { ScanReport } from "../scan/types.js";
import type { JsonValue } from "@future-agi/omega-core";
import { acquireLock, releaseLock } from "./lock.js";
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

export function createLiveOperations(runtime: ShiftRuntime, workflowId: string): ShiftOperations {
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
  };
}

async function writeArtifact(filePath: string, value: unknown): Promise<void> {
  await mkdir(join(filePath, ".."), { recursive: true });
  await writeFile(filePath, `${redactSecrets(JSON.stringify(value, null, 2))}\n`, "utf8");
}

async function readArtifact<T>(filePath: string): Promise<T> {
  return JSON.parse(await readFile(filePath, "utf8")) as T;
}

function asJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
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
    execute: async () => {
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
      const issue = report.issues.find((item) => item.eligibleForPhase2C) ?? null;
      if (issue) {
        await acquireLock(runtime.paths.locks, `issue-${issue.key}`, workflowId);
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
      await appendRunLog(files.log, {
        event: "stage_complete",
        stage: "scan",
        workflowId,
        issueKey: issue?.key ?? null,
        totalIssues: report.totalIssues,
      });
      return asJson(report);
    },
  });

  const fixTool = tool({
    name: "redline_fix",
    description: "Run a Phase 2C fix only when the scan found an eligible issue.",
    inputSchema: { workflowId: "string" },
    execute: async () => {
      let state = await statePromise;
      if (state.completedStages.includes("fix") && state.fixStatus === "succeeded") {
        return asJson({ reused: true, status: state.fixStatus, issueKey: state.issueKey });
      }
      const scan = await readArtifact<ScanReport>(files.scan);
      if (!scan.eligibleForPhase2C) {
        state = await persist(runtime, state, {
          stage: "propose",
          fixStatus: "no_eligible_issue",
          completedStages: [...new Set([...state.completedStages, "select" as WorkflowStage, "fix" as WorkflowStage])],
        });
        statePromise = Promise.resolve(state);
        return asJson(emptyFix());
      }
      if (runtime.hangDuringFix) {
        await appendRunLog(files.log, { event: "stage_start", stage: "fix", workflowId });
        await new Promise(() => {
          setInterval(() => undefined, 1_000);
        });
      }
      const fix = await withBoundedRetry(async () => {
        const next = await journalSafeOps.fix(scan);
        if (isRetryableFixFailure(next)) {
          throw new Error(next.reason);
        }
        return next;
      }, {
        ...stageRetry(runtime),
        onAttempt: async (attempt, error) => {
          const reason = redactSecrets(error instanceof Error ? error.message : String(error));
          state = await persist(runtime, state, {
            attempts: { ...state.attempts, fix: attempt },
            failure: reason,
          });
          await appendRunLog(files.log, {
            event: "stage_retry",
            stage: "fix",
            workflowId,
            attempt,
            reason,
          });
        },
      });
      await writeArtifact(files.fix, fix);
      state = await persist(runtime, state, {
        stage: "propose",
        issueKey: fix.issueKey,
        branch: fix.branch,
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
      if (fix.status === "failed" || fix.status === "rejected") {
        throw new Error(fix.reason);
      }
      return asJson(fix);
    },
  });

  const proposeTool = tool({
    name: "redline_propose",
    description: "Validate a successful fix and open an unmerged pull request.",
    inputSchema: { workflowId: "string" },
    execute: async () => {
      let state = await statePromise;
      if (state.completedStages.includes("propose") && state.pullRequestUrl) {
        return asJson({ reused: true, pullRequestUrl: state.pullRequestUrl });
      }
      const scan = await readArtifact<ScanReport>(files.scan);
      if (!scan.eligibleForPhase2C || state.fixStatus !== "succeeded") {
        const skipped = await journalSafeOps.propose(scan, emptyFix());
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
      const proposal = await withBoundedRetry(async () => {
        const next = await journalSafeOps.propose(scan, fix);
        if (next.status === "failed" && isTransientFailure(next.reason)) {
          throw new Error(next.reason);
        }
        return next;
      }, {
        ...stageRetry(runtime),
        onAttempt: async (attempt, error) => {
          state = await persist(runtime, state, {
            attempts: { ...state.attempts, propose: attempt },
            failure: redactSecrets(error instanceof Error ? error.message : String(error)),
          });
        },
      });
      state = await persist(runtime, state, {
        stage: "report",
        proposalStatus: proposal.status,
        commitSha: proposal.commitSha,
        analysisId: proposal.analysisId,
        pullRequestUrl: proposal.pullRequestUrl,
        completedStages: [...new Set([...state.completedStages, "propose" as WorkflowStage])],
        failure: proposal.status === "succeeded" || proposal.status === "no_eligible_issue" ? null : proposal.reason,
      });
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
    },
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
      await releaseLock(runtime.paths.locks, `issue-${state.issueKey}`);
    }
    await releaseLock(runtime.paths.locks, "runner");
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
      await releaseLock(runtime.paths.locks, `issue-${state.issueKey}`);
    }
    await releaseLock(runtime.paths.locks, "runner");
    throw error;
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
  await appendRunLog(files.log, {
    event: "recovered",
    workflowId,
    completed: checkpoint.completedNodeIds,
    next: checkpoint.nextNodeIds,
  });
  try {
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
      await releaseLock(runtime.paths.locks, `issue-${state.issueKey}`);
    }
    await releaseLock(runtime.paths.locks, "runner");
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
        await releaseLock(runtime.paths.locks, `issue-${state.issueKey}`);
      }
    }
    await releaseLock(runtime.paths.locks, "runner");
    throw error;
  }
}

export async function writePhase2eReport(paths: RedlinePaths, state: WorkflowState): Promise<string> {
  await mkdir(paths.evidence, { recursive: true });
  const filePath = join(paths.evidence, "phase-2e-workflow-report.json");
  await writeFile(filePath, `${redactSecrets(JSON.stringify(state, null, 2))}\n`, "utf8");
  return filePath;
}

export { readSavedCheckpoint };
