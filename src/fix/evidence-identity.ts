import { open } from "node:fs/promises";
import { join } from "node:path";
import { normalizeFsPath } from "./worktree-owner.js";
import { summarizeToolEvidence, type TirionExecutionEvidence, type TirionToolEvent } from "./tools.js";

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

async function readEvidenceJson(path: string, limit: number): Promise<unknown> {
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > limit) throw new Error("Bound evidence exceeds the size limit.");
    try { return JSON.parse(buffer.subarray(0, offset).toString("utf8")) as unknown; }
    catch { throw new Error("Bound evidence is not valid JSON."); }
  } finally {
    await file.close();
  }
}

export async function loadBoundEvidence(
  evidenceDir: string,
  expected: EvidenceIdentity,
): Promise<TirionExecutionEvidence> {
  const identity = parseEvidenceIdentity(await readEvidenceJson(join(evidenceDir, "identity.json"), 16 * 1024));
  assertEvidenceIdentity(identity, expected);

  const value = await readEvidenceJson(join(evidenceDir, "tool-events.json"), 8 * 1024 * 1024);
  if (!isRecord(value)) throw new Error("Bound fix evidence is malformed.");
  // Legacy records without a provenance label remain diagnostic claims only.
  if (value.provenance !== undefined && value.provenance !== "subprocess_reported") {
    throw new Error("Unrecognized tool evidence provenance.");
  }
  const parsed = value as Partial<TirionExecutionEvidence>;
  if (typeof parsed.toolCalls !== "number" || !Array.isArray(parsed.events)) {
    throw new Error("Bound fix evidence is missing genuine tool-call records.");
  }
  const evidence = summarizeToolEvidence(parsed.events as TirionToolEvent[]);
  if (parsed.toolCalls !== evidence.toolCalls || parsed.readCalls !== evidence.readCalls ||
      parsed.editCalls !== evidence.editCalls || parsed.investigatedBeforeEdit !== evidence.investigatedBeforeEdit) {
    throw new Error("Bound fix evidence has inconsistent tool-call counts.");
  }
  return evidence;
}
