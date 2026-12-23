import { randomUUID } from "node:crypto";
import { link, readFile, unlink, writeFile } from "node:fs/promises";
import { processIsAlive } from "./state.js";

interface RecoveryOwner {
  readonly pid: number;
  readonly token: string;
}

function parseRecoveryOwner(value: unknown): RecoveryOwner {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !Number.isSafeInteger((value as Partial<RecoveryOwner>).pid) ||
    ((value as Partial<RecoveryOwner>).pid as number) <= 0 ||
    typeof (value as Partial<RecoveryOwner>).token !== "string" ||
    !(value as Partial<RecoveryOwner>).token
  ) {
    throw new Error("A stale-lock recovery guard is malformed and cannot be verified.");
  }
  return value as RecoveryOwner;
}

export async function acquireRecoveryGuard(
  path: string,
  linkFile: typeof link = link,
): Promise<() => Promise<void>> {
  const deadline = Date.now() + 10_000;
  while (true) {
    const owner: RecoveryOwner = { pid: process.pid, token: randomUUID() };
    const temporaryPath = `${path}.tmp-${randomUUID()}`;
    let acquired = false;
    let contended = false;
    try {
      await writeFile(temporaryPath, `${JSON.stringify(owner)}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      try {
        await linkFile(temporaryPath, path);
        acquired = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EEXIST") {
          contended = true;
        } else if (code === "EPERM" && process.platform === "win32" && Date.now() < deadline) {
          contended = true;
        } else {
          throw error;
        }
      } finally {
        await unlink(temporaryPath);
      }
      if (acquired) {
        return async () => {
          while (true) {
            try {
              const current = parseRecoveryOwner(JSON.parse(await readFile(path, "utf8")) as unknown);
              if (current.token !== owner.token || current.pid !== owner.pid) {
                throw new Error("Stale-lock recovery guard ownership changed before release.");
              }
              await unlink(path);
              return;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "EPERM" ||
                  process.platform !== "win32" || Date.now() >= deadline) throw error;
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
          }
        };
      }
      if (!contended) {
        throw new Error("Unable to acquire stale-lock recovery guard.");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }

    let existing: RecoveryOwner;
    try {
      existing = parseRecoveryOwner(JSON.parse(await readFile(path, "utf8")) as unknown);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        if (Date.now() >= deadline) {
          throw new Error("Timed out waiting for stale-lock recovery.");
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
        continue;
      }
      // Windows can report EPERM while another owner removes the guard.
      // The path may already be gone by the time a separate stat runs.
      if (code === "EPERM" && process.platform === "win32" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        continue;
      }
      throw error instanceof SyntaxError
        ? new Error("A stale-lock recovery guard is malformed and cannot be verified.")
        : error;
    }
    if (!processIsAlive(existing.pid)) {
      throw new Error("A stale-lock recovery guard has a dead owner and requires manual verification.");
    }
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for stale-lock recovery.");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
