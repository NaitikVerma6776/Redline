import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { acquireRecoveryGuard } from "./recovery-lock.js";
import { processIsAlive } from "./state.js";

export interface WorkflowLock {
  readonly key: string;
  readonly workflowId: string;
  readonly pid: number;
  readonly acquiredAt: string;
}

export function lockPath(locksDir: string, key: string): string {
  return join(locksDir, `${key.replace(/[^A-Za-z0-9._-]/g, "-")}.json`);
}

function parseWorkflowLock(value: unknown, key: string): WorkflowLock {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    typeof (value as Partial<WorkflowLock>).key !== "string" ||
    (value as Partial<WorkflowLock>).key !== key ||
    typeof (value as Partial<WorkflowLock>).workflowId !== "string" ||
    !(value as Partial<WorkflowLock>).workflowId ||
    !Number.isSafeInteger((value as Partial<WorkflowLock>).pid) ||
    ((value as Partial<WorkflowLock>).pid as number) <= 0 ||
    typeof (value as Partial<WorkflowLock>).acquiredAt !== "string" ||
    !Number.isFinite(Date.parse((value as Partial<WorkflowLock>).acquiredAt as string))
  ) {
    throw new Error(`Workflow lock ${key} is malformed and cannot be verified.`);
  }
  return value as WorkflowLock;
}

async function readWorkflowLock(filePath: string, key: string): Promise<WorkflowLock | null> {
  let contents: string;
  try {
    contents = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents) as unknown;
  } catch {
    throw new Error(`Workflow lock ${key} is malformed and cannot be verified.`);
  }
  return parseWorkflowLock(parsed, key);
}

export async function acquireLock(locksDir: string, key: string, workflowId: string): Promise<WorkflowLock> {
  await mkdir(locksDir, { recursive: true, mode: 0o700 });
  const filePath = lockPath(locksDir, key);
  while (true) {
    const lock: WorkflowLock = {
      key,
      workflowId,
      pid: process.pid,
      acquiredAt: new Date().toISOString(),
    };
    const temporaryPath = `${filePath}.tmp-${randomUUID()}`;
    try {
      await writeFile(temporaryPath, `${JSON.stringify(lock, null, 2)}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      try {
        await link(temporaryPath, filePath);
      } finally {
        await unlink(temporaryPath);
      }
      return lock;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }

    const existing = await readWorkflowLock(filePath, key);
    if (!existing) {
      continue;
    }
    if (existing.pid === process.pid && existing.workflowId === workflowId) {
      return existing;
    }
    if (processIsAlive(existing.pid)) {
      throw new Error(`Workflow lock ${key} is already held by workflow ${existing.workflowId}.`);
    }

    const releaseRecoveryGuard = await acquireRecoveryGuard(`${filePath}.recovery`);
    try {
      const current = await readWorkflowLock(filePath, key);
      if (!current) {
        continue;
      }
      if (processIsAlive(current.pid)) {
        throw new Error(`Workflow lock ${key} is already held by workflow ${current.workflowId}.`);
      }
      const stalePath = `${filePath}.stale-${randomUUID()}`;
      try {
        await rename(filePath, stalePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
        throw error;
      }
      await unlink(stalePath);
    } finally {
      await releaseRecoveryGuard();
    }
  }
}

export async function assertLockOwnedByWorkflow(
  locksDir: string,
  key: string,
  workflowId: string,
): Promise<void> {
  const existing = await readWorkflowLock(lockPath(locksDir, key), key);
  if (!existing) {
    throw new Error(`Workflow lock ${key} is missing and cannot be verified.`);
  }
  if (existing.workflowId !== workflowId || existing.pid !== process.pid) {
    throw new Error(`Workflow lock ${key} is owned by another active workflow.`);
  }
}

export async function releaseLock(locksDir: string, key: string, workflowId?: string): Promise<void> {
  const filePath = lockPath(locksDir, key);
  const existing = await readWorkflowLock(filePath, key);
  if (!existing) {
    return;
  }
  if (
    (workflowId !== undefined && existing.workflowId !== workflowId) ||
    existing.pid !== process.pid
  ) {
    return;
  }
  await unlink(filePath);
}
