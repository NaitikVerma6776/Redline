import { access } from "node:fs/promises";
import { readSavedCheckpoint } from "../checkpoint-file.js";
import type { RedlineConfig } from "../config.js";
import { appendRunLog, redactSecrets } from "../log.js";
import type { RedlinePaths } from "../paths.js";
import { resumeShift, shiftPaths, startShift, writePhase2eReport, type ShiftOperations, type ShiftRuntime } from "./engine.js";
import {
  activeWorkflowPath,
  decideRecovery,
  readWorkflowState,
  type RecoveryDecision,
} from "./state.js";

export interface RunnerControl {
  stopped: boolean;
}

export function createRunnerControl(): RunnerControl {
  return { stopped: false };
}

export function installShutdownHandlers(control: RunnerControl, logPath: string): void {
  const stop = (signal: string) => {
    control.stopped = true;
    void appendRunLog(logPath, { event: "shutdown", reason: signal });
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function inspectActiveWorkflow(
  paths: RedlinePaths,
  stallMs: number,
): Promise<RecoveryDecision> {
  const activePath = activeWorkflowPath(paths.workflows);
  if (!(await exists(activePath))) {
    return decideRecovery({ state: null, checkpointPresent: false, stallMs });
  }
  try {
    const state = await readWorkflowState(activePath);
    const checkpointPresent = await exists(shiftPaths(paths, state.workflowId).checkpoint);
    return decideRecovery({ state, checkpointPresent, stallMs });
  } catch (error) {
    return {
      action: "needs_human",
      reason: redactSecrets(error instanceof Error ? error.message : String(error)),
      state: null,
    };
  }
}

export async function runUnattendedShift(options: {
  readonly config: RedlineConfig;
  readonly paths: RedlinePaths;
  readonly repoPath: string;
  readonly operations?: ShiftOperations;
  readonly control?: RunnerControl;
  readonly maxRuntimeMs?: number;
  readonly pollIntervalMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}): Promise<{ polls: number; lastWorkflowId: string | null; stopped: boolean }> {
  const control = options.control ?? createRunnerControl();
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const maxRuntimeMs = options.maxRuntimeMs ?? options.config.maxRuntimeMs;
  const pollIntervalMs = options.pollIntervalMs ?? options.config.pollIntervalMs;
  const started = now();
  const logPath = `${options.paths.runs}/phase2e-shift.jsonl`;
  const runtime: ShiftRuntime = {
    config: options.config,
    paths: options.paths,
    repoPath: options.repoPath,
    ...(options.operations ? { operations: options.operations } : {}),
  };
  let polls = 0;
  let lastWorkflowId: string | null = null;
  let consecutiveFailures = 0;
  const processedIssueKeys = new Set<string>();

  await appendRunLog(logPath, {
    event: "runner_start",
    maxRuntimeMs,
    pollIntervalMs,
    mode: options.config.mode,
  });

  while (!control.stopped) {
    const decision = await inspectActiveWorkflow(options.paths, options.config.stallMs);
    await appendRunLog(logPath, {
      event: "recovery_decision",
      action: decision.action,
      reason: decision.reason,
      workflowId: decision.state?.workflowId ?? null,
    });

    if (decision.action === "needs_human" || decision.action === "refuse_overlap") {
      if (decision.state) {
        await writePhase2eReport(options.paths, decision.state);
      }
      throw new Error(decision.reason);
    }

    polls += 1;
    try {
      if (decision.action === "resume" && decision.state) {
        lastWorkflowId = decision.state.workflowId;
        const saved = await readSavedCheckpoint(shiftPaths(options.paths, decision.state.workflowId).checkpoint);
        await resumeShift(runtime, decision.state.workflowId, saved.checkpoint, options.operations);
      } else if (decision.action === "start" || decision.action === "skip_completed") {
        lastWorkflowId = `shift-${now()}`;
        await startShift(runtime, lastWorkflowId, options.operations);
      }
      consecutiveFailures = 0;
    } catch (error) {
      consecutiveFailures += 1;
      const reason = redactSecrets(error instanceof Error ? error.message : String(error));
      await appendRunLog(logPath, {
        event: "poll_failed",
        workflowId: lastWorkflowId,
        attempt: consecutiveFailures,
        reason,
      });
      const failedState = await readWorkflowState(activeWorkflowPath(options.paths.workflows)).catch(() => null);
      if (failedState) {
        await writePhase2eReport(options.paths, failedState);
        if (failedState.issueKey) {
          processedIssueKeys.add(failedState.issueKey);
        }
      }
      if (processedIssueKeys.size >= options.config.maxIssues) {
        throw error instanceof Error ? error : new Error(reason);
      }
      if (consecutiveFailures >= options.config.retryAttempts || control.stopped || now() - started >= maxRuntimeMs) {
        throw error instanceof Error ? error : new Error(reason);
      }
      await sleep(pollIntervalMs);
      continue;
    }

    const latest = decision.state
      ? await readWorkflowState(activeWorkflowPath(options.paths.workflows)).catch(() => decision.state)
      : await readWorkflowState(activeWorkflowPath(options.paths.workflows)).catch(() => null);
    if (latest) {
      await writePhase2eReport(options.paths, latest);
      if (latest.issueKey) {
        processedIssueKeys.add(latest.issueKey);
      }
    }

    if (processedIssueKeys.size >= options.config.maxIssues) {
      break;
    }

    if (control.stopped || now() - started >= maxRuntimeMs) {
      break;
    }
    await sleep(pollIntervalMs);
  }

  await appendRunLog(logPath, {
    event: "runner_stop",
    polls,
    stopped: control.stopped,
    elapsedMs: now() - started,
  });
  return { polls, lastWorkflowId, stopped: control.stopped };
}
