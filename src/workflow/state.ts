import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writePrivateAtomic } from "../private-file.js";
import { redactSecrets, serializePrivateState } from "../log.js";

export type WorkflowStage = "scan" | "select" | "fix" | "propose" | "report" | "finished";
export type WorkflowStatus = "running" | "succeeded" | "failed" | "needs_human" | "stopped";

export interface WorkflowState {
  readonly workflowId: string;
  readonly shiftId: string;
  readonly stage: WorkflowStage;
  readonly status: WorkflowStatus;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly heartbeatAt: string;
  readonly repository: string;
  readonly projectKey: string;
  readonly issueKey: string | null;
  readonly branch: string | null;
  readonly commitSha: string | null;
  readonly analysisId: string | null;
  readonly pullRequestUrl: string | null;
  readonly scanStatus: string | null;
  readonly fixStatus: string | null;
  readonly proposalStatus: string | null;
  readonly completedStages: readonly WorkflowStage[];
  readonly attempts: Readonly<Record<string, number>>;
  readonly failure: string | null;
  readonly ownerPid: number | null;
}

export interface RecoveryDecision {
  readonly action: "start" | "resume" | "skip_completed" | "needs_human" | "refuse_overlap";
  readonly reason: string;
  readonly state: WorkflowState | null;
}

const STAGES: readonly WorkflowStage[] = ["scan", "select", "fix", "propose", "report", "finished"];
const STATUSES: readonly WorkflowStatus[] = ["running", "succeeded", "failed", "needs_human", "stopped"];

export function workflowStatePath(workflowsDir: string, workflowId: string): string {
  return join(workflowsDir, `${workflowId}.json`);
}

export function activeWorkflowPath(workflowsDir: string): string {
  return join(workflowsDir, "active.json");
}

function containsSecretShape(value: string): boolean {
  return /gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|AIza[0-9A-Za-z_-]{20,}|sk-ant-|sqp_[A-Za-z0-9]{8,}/.test(
    value,
  );
}

export function sanitizeWorkflowState(state: WorkflowState): WorkflowState {
  const safe = { ...state, failure: typeof state.failure === "string" ? redactSecrets(state.failure) : null };
  const serialized = serializePrivateState(safe);
  if (containsSecretShape(serialized)) throw new Error("Workflow state still contains a secret-shaped value.");
  return JSON.parse(serialized) as WorkflowState;
}

export function validateWorkflowState(raw: unknown): WorkflowState {
  if (!raw || typeof raw !== "object") {
    throw new Error("Workflow state is not an object.");
  }
  const state = raw as Partial<WorkflowState>;
  if (!state.workflowId || !state.shiftId || !state.startedAt || !state.updatedAt || !state.heartbeatAt) {
    throw new Error("Workflow state is missing required identity or timestamps.");
  }
  if (!state.stage || !STAGES.includes(state.stage)) {
    throw new Error("Workflow state has an unknown stage.");
  }
  if (!state.status || !STATUSES.includes(state.status)) {
    throw new Error("Workflow state has an unknown status.");
  }
  if (!Array.isArray(state.completedStages)) {
    throw new Error("Workflow state is missing completed stages.");
  }
  if (state.stage === "propose" && state.completedStages.includes("fix") && !state.issueKey) {
    throw new Error("Workflow state is inconsistent: proposal stage has no issue key.");
  }
  if (state.status === "succeeded" && state.proposalStatus === "succeeded" && !state.pullRequestUrl && state.issueKey) {
    throw new Error("Workflow state is inconsistent: a successful proposal has no pull request URL.");
  }
  return sanitizeWorkflowState(state as WorkflowState);
}

export async function writeWorkflowState(filePath: string, state: WorkflowState): Promise<WorkflowState> {
  const safe = sanitizeWorkflowState({
    ...state,
    failure: state.failure ? redactSecrets(state.failure) : null,
    updatedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
  });
  await writePrivateAtomic(filePath, JSON.stringify(safe, null, 2) + "\n");
  return safe;
}

export async function readWorkflowState(filePath: string): Promise<WorkflowState> {
  const raw = await readFile(filePath, "utf8");
  return validateWorkflowState(JSON.parse(raw) as unknown);
}

export function createWorkflowState(input: {
  readonly workflowId: string;
  readonly shiftId: string;
  readonly repository: string;
  readonly projectKey: string;
}): WorkflowState {
  const now = new Date().toISOString();
  return {
    workflowId: input.workflowId,
    shiftId: input.shiftId,
    stage: "scan",
    status: "running",
    startedAt: now,
    updatedAt: now,
    heartbeatAt: now,
    repository: input.repository,
    projectKey: input.projectKey,
    issueKey: null,
    branch: null,
    commitSha: null,
    analysisId: null,
    pullRequestUrl: null,
    scanStatus: null,
    fixStatus: null,
    proposalStatus: null,
    completedStages: [],
    attempts: {},
    failure: null,
    ownerPid: process.pid,
  };
}

export type ProcessLiveness = "alive" | "absent" | "unknown";

export function processLiveness(pid: number | null): ProcessLiveness {
  if (!Number.isSafeInteger(pid) || pid === null || pid <= 0) return "unknown";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "absent" : "unknown";
  }
}

// Unknown includes permission denied. Treat it as occupied, never as stale.
export function processIsAlive(pid: number | null): boolean {
  return processLiveness(pid) !== "absent";
}

export function decideRecovery(options: {
  readonly state: WorkflowState | null;
  readonly checkpointPresent: boolean;
  readonly nowMs?: number;
  readonly stallMs: number;
  readonly currentPid?: number;
}): RecoveryDecision {
  const nowMs = options.nowMs ?? Date.now();
  const currentPid = options.currentPid ?? process.pid;
  if (!options.state) {
    if (options.checkpointPresent) {
      return {
        action: "needs_human",
        reason: "A checkpoint exists but the workflow state file is missing.",
        state: null,
      };
    }
    return { action: "start", reason: "No unfinished workflow was found.", state: null };
  }

  const state = options.state;
  if (state.status === "succeeded" || state.status === "stopped") {
    return { action: "skip_completed", reason: "The previous workflow already finished.", state };
  }
  if (state.status === "needs_human") {
    return { action: "needs_human", reason: state.failure ?? "The workflow requires explicit handling.", state };
  }
  if (state.status === "running" && state.ownerPid && state.ownerPid !== currentPid && processIsAlive(state.ownerPid)) {
    return {
      action: "refuse_overlap",
      reason: "Another Redline process is already running this workflow.",
      state,
    };
  }
  if (!Number.isFinite(Date.parse(state.heartbeatAt)) || !Number.isFinite(Date.parse(state.updatedAt))) {
    return {
      action: "needs_human",
      reason: "Workflow timestamps are inconsistent and cannot be trusted.",
      state,
    };
  }
  if (!options.checkpointPresent && (state.status === "running" || state.status === "failed")) {
    return {
      action: "needs_human",
      reason: "The workflow did not finish, and no verified checkpoint is available.",
      state,
    };
  }
  const heartbeatAge = nowMs - Date.parse(state.heartbeatAt);
  if (state.status === "running" && Number.isFinite(heartbeatAge) && heartbeatAge > options.stallMs && processIsAlive(state.ownerPid) && state.ownerPid !== currentPid) {
    return {
      action: "refuse_overlap",
      reason: "The workflow heartbeat is stale, but the owning process is still alive.",
      state,
    };
  }
  if (state.completedStages.includes("propose") && state.proposalStatus === "succeeded" && state.pullRequestUrl) {
    return {
      action: "skip_completed",
      reason: "The pull request was already recorded. Recovery will not create another one.",
      state,
    };
  }
  return {
    action: "resume",
    reason: "Resume from the last verified checkpoint.",
    state,
  };
}
