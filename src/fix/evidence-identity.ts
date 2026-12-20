import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeFsPath } from "./worktree-owner.js";
import type { TirionExecutionEvidence } from "./tools.js";

export interface EvidenceIdentity {
  readonly workflowId: string;
  readonly issueKey: string;
  readonly worktreePath: string;
  readonly attemptId: string;
  readonly baseSha: string;
  readonly repoPath: string;
}

export interface BoundFixEvidence extends TirionExecutionEvidence {
  readonly identity: EvidenceIdentity;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function parseEvidenceIdentity(value: unknown): EvidenceIdentity | null {
  if (!isRecord(value)) {
    return null;
  }
  if (
    typeof value.workflowId !== "string" ||
    typeof value.issueKey !== "string" ||
    typeof value.worktreePath !== "string" ||
    typeof value.attemptId !== "string" ||
    typeof value.baseSha !== "string" ||
    typeof value.repoPath !== "string"
  ) {
    return null;
  }
  return {
    workflowId: value.workflowId,
    issueKey: value.issueKey,
    worktreePath: value.worktreePath,
    attemptId: value.attemptId,
    baseSha: value.baseSha,
    repoPath: value.repoPath,
  };
}

export function assertEvidenceIdentity(actual: EvidenceIdentity | null, expected: EvidenceIdentity): void {
  if (!actual) {
    throw new Error("Fix evidence is missing workflow, issue, worktree, attempt, or base identity.");
  }
  if (actual.workflowId !== expected.workflowId) {
    throw new Error("Fix evidence belongs to a different workflow.");
  }
  if (actual.issueKey !== expected.issueKey) {
    throw new Error("Fix evidence belongs to a different issue.");
  }
  if (normalizeFsPath(actual.worktreePath) !== normalizeFsPath(expected.worktreePath)) {
    throw new Error("Fix evidence belongs to a different worktree.");
  }
  if (actual.attemptId !== expected.attemptId) {
    throw new Error("Fix evidence belongs to a different attempt.");
  }
  if (actual.baseSha !== expected.baseSha) {
    throw new Error("Fix evidence was recorded against a different base commit.");
  }
  if (normalizeFsPath(actual.repoPath) !== normalizeFsPath(expected.repoPath)) {
    throw new Error("Fix evidence belongs to a different repository.");
  }
}

export async function loadBoundEvidence(
  evidenceDir: string,
  expected: EvidenceIdentity,
): Promise<TirionExecutionEvidence> {
  const identityRaw = await readFile(join(evidenceDir, "identity.json"), "utf8");
  const identity = parseEvidenceIdentity(JSON.parse(identityRaw) as unknown);
  assertEvidenceIdentity(identity, expected);

  const parsed = JSON.parse(await readFile(join(evidenceDir, "tool-events.json"), "utf8")) as Partial<TirionExecutionEvidence>;
  if (typeof parsed.toolCalls !== "number" || !Array.isArray(parsed.events)) {
    throw new Error("Bound fix evidence is missing genuine tool-call records.");
  }
  return {
    toolCalls: parsed.toolCalls,
    readCalls: parsed.readCalls ?? 0,
    editCalls: parsed.editCalls ?? 0,
    events: parsed.events,
    investigatedBeforeEdit: parsed.investigatedBeforeEdit === true,
  };
}
