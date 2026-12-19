import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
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

export async function acquireLock(locksDir: string, key: string, workflowId: string): Promise<WorkflowLock> {
  await mkdir(locksDir, { recursive: true });
  const filePath = lockPath(locksDir, key);
  try {
    const existing = JSON.parse(await readFile(filePath, "utf8")) as WorkflowLock;
    if (existing.pid !== process.pid && processIsAlive(existing.pid)) {
      throw new Error(`Workflow lock ${key} is already held by process ${existing.pid}.`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) {
      throw error;
    }
  }
  const lock: WorkflowLock = {
    key,
    workflowId,
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
  };
  const temporaryPath = `${filePath}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
  await rename(temporaryPath, filePath);
  return lock;
}

export async function releaseLock(locksDir: string, key: string): Promise<void> {
  try {
    await unlink(lockPath(locksDir, key));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}
