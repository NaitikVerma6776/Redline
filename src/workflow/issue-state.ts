import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { acquireRecoveryGuard } from "./recovery-lock.js";
import { processIsAlive } from "./state.js";
import { redactSecrets, serializePrivateState } from "../log.js";
import { writePrivateAtomic } from "../private-file.js";

export type IssueProcessingStatus = "in_progress" | "failed" | "fix_succeeded" | "pr_open";

export interface IssueProcessingRecord {
  readonly status: IssueProcessingStatus;
  readonly failures: number;
  readonly failedAttemptIds: readonly string[];
  readonly branch: string | null;
  readonly pullRequestUrl: string | null;
  readonly lastError: string | null;
}

export interface IssueProcessingState {
  readonly version: 1;
  readonly repository: string;
  readonly projectKey: string;
  readonly issues: Readonly<Record<string, IssueProcessingRecord>>;
}

export function addIssueFailure(
  previous: IssueProcessingRecord | undefined,
  attemptId: string,
  branch: string,
  reason: string,
): IssueProcessingRecord {
  if (!attemptId.trim()) {
    throw new Error("An issue failure must have an attempt ID.");
  }
  const record = previous ?? {
    status: "failed" as const,
    failures: 0,
    failedAttemptIds: [],
    branch: null,
    pullRequestUrl: null,
    lastError: null,
  };
  if (record.failedAttemptIds.includes(attemptId)) {
    return record;
  }
  return {
    ...record,
    status: "failed",
    failures: record.failures + 1,
    failedAttemptIds: [...record.failedAttemptIds, attemptId],
    branch: record.branch ?? branch,
    lastError: reason,
  };
}

export function issueProcessingStatePath(workflowsDir: string): string {
  return join(workflowsDir, "issue-processing.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateRecord(value: unknown, issueKey: string): IssueProcessingRecord {
  if (!isRecord(value)) {
    throw new Error(`Issue processing state for ${issueKey} is invalid.`);
  }
  const statuses: readonly IssueProcessingStatus[] = ["in_progress", "failed", "fix_succeeded", "pr_open"];
  if (
    typeof value.status !== "string" ||
    !statuses.includes(value.status as IssueProcessingStatus) ||
    !Number.isSafeInteger(value.failures) ||
    (value.failures as number) < 0 ||
    !(value.branch === null || typeof value.branch === "string") ||
    !(value.pullRequestUrl === null || typeof value.pullRequestUrl === "string") ||
    !(value.lastError === null || typeof value.lastError === "string") ||
    (value.failedAttemptIds !== undefined &&
      (!Array.isArray(value.failedAttemptIds) ||
        !value.failedAttemptIds.every((item) => typeof item === "string" && item.length > 0) ||
        new Set(value.failedAttemptIds).size !== value.failedAttemptIds.length))
  ) {
    throw new Error(`Issue processing state for ${issueKey} is invalid.`);
  }
  if (value.status === "pr_open" && (!value.branch || !value.pullRequestUrl)) {
    throw new Error(`Open pull request state for ${issueKey} is incomplete.`);
  }
  return {
    status: value.status as IssueProcessingStatus,
    failures: value.failures as number,
    failedAttemptIds: Array.isArray(value.failedAttemptIds)
      ? value.failedAttemptIds as string[]
      : [],
    branch: value.branch as string | null,
    pullRequestUrl: value.pullRequestUrl as string | null,
    lastError: value.lastError as string | null,
  };
}

export function validateIssueProcessingState(
  value: unknown,
  repository: string,
  projectKey: string,
): IssueProcessingState {
  if (!isRecord(value) || value.version !== 1 || value.repository !== repository || value.projectKey !== projectKey) {
    throw new Error("Issue processing state is missing, malformed, or belongs to a different project.");
  }
  if (!isRecord(value.issues)) {
    throw new Error("Issue processing state has no valid issue map.");
  }
  const issues: Record<string, IssueProcessingRecord> = {};
  for (const [issueKey, record] of Object.entries(value.issues)) {
    if (!issueKey.trim()) {
      throw new Error("Issue processing state contains an empty issue key.");
    }
    issues[issueKey] = validateRecord(record, issueKey);
  }
  return {
    version: 1,
    repository,
    projectKey,
    issues,
  };
}

export async function readIssueProcessingState(
  workflowsDir: string,
  repository: string,
  projectKey: string,
): Promise<IssueProcessingState> {
  const path = issueProcessingStatePath(workflowsDir);
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, repository, projectKey, issues: {} };
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents) as unknown;
  } catch {
    throw new Error("Issue processing state is not valid JSON.");
  }
  return validateIssueProcessingState(parsed, repository, projectKey);
}

export async function writeIssueProcessingState(
  workflowsDir: string,
  state: IssueProcessingState,
): Promise<IssueProcessingState> {
  const validated = validateIssueProcessingState(state, state.repository, state.projectKey);
  const safe = {
    ...validated,
    issues: Object.fromEntries(Object.entries(validated.issues).map(([key, record]) => [
      key, { ...record, lastError: record.lastError === null ? null : redactSecrets(record.lastError) },
    ])),
  };
  serializePrivateState(safe);
  const path = issueProcessingStatePath(workflowsDir);
  await writePrivateAtomic(path, JSON.stringify(safe, null, 2) + "\n");
  return safe;
}

interface IssueStateLockOwner {
  readonly pid: number;
  readonly token: string;
  readonly acquiredAt: string;
}

function isWindowsPathRace(error: unknown, platform: NodeJS.Platform): boolean {
  return platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM";
}

function waitForIssueStateLock(deadline: number, message: string): Promise<void> {
  if (Date.now() >= deadline) {
    throw new Error(message);
  }
  return new Promise((resolve) => setTimeout(resolve, 20));
}

function parseIssueStateLock(value: unknown): IssueStateLockOwner {
  if (
    !isRecord(value) ||
    !Number.isSafeInteger(value.pid) ||
    (value.pid as number) <= 0 ||
    typeof value.token !== "string" ||
    !value.token ||
    typeof value.acquiredAt !== "string" ||
    !Number.isFinite(Date.parse(value.acquiredAt))
  ) {
    throw new Error("Issue processing lock is malformed and cannot be verified.");
  }
  return {
    pid: value.pid as number,
    token: value.token,
    acquiredAt: value.acquiredAt,
  };
}

export interface IssueStateLockOptions {
  readonly mkdirImpl?: (path: string) => Promise<unknown>;
  readonly platform?: NodeJS.Platform;
}

export async function acquireIssueStateLock(
  workflowsDir: string,
  options: IssueStateLockOptions = {},
): Promise<() => Promise<void>> {
  const lockDir = join(workflowsDir, "issue-processing.lock");
  const ownerPath = join(lockDir, "owner.json");
  const deadline = Date.now() + 10_000;
  const mkdirImpl = options.mkdirImpl ?? ((path) => mkdir(path));
  const platform = options.platform ?? process.platform;

  while (true) {
    try {
      await mkdirImpl(lockDir);
      const owner: IssueStateLockOwner = {
        pid: process.pid,
        token: randomUUID(),
        acquiredAt: new Date().toISOString(),
      };
      const temporaryPath = join(lockDir, `owner.${randomUUID()}.tmp`);
      try {
        await writeFile(temporaryPath, `${JSON.stringify(owner)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
        await link(temporaryPath, ownerPath);
        await unlink(temporaryPath);
      } catch (error) {
        await rm(lockDir, { recursive: true, force: true });
        throw error;
      }
      return async () => {
        const current = parseIssueStateLock(JSON.parse(await readFile(ownerPath, "utf8")) as unknown);
        if (current.token !== owner.token) {
          throw new Error("Issue processing lock ownership changed before release.");
        }
        await rm(lockDir, { recursive: true });
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        // Continue to verify the existing owner below.
      } else if (isWindowsPathRace(error, platform)) {
        try {
          if (!(await stat(lockDir)).isDirectory()) {
            throw error;
          }
        } catch (verificationError) {
          if ((verificationError as NodeJS.ErrnoException).code === "ENOENT") {
            await waitForIssueStateLock(deadline, "Timed out waiting for the issue processing state lock.");
            continue;
          }
          throw error;
        }
      } else {
        throw error;
      }
    }

    let existing: IssueStateLockOwner;
    try {
      existing = parseIssueStateLock(JSON.parse(await readFile(ownerPath, "utf8")) as unknown);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        continue;
      }
      if (isWindowsPathRace(error, platform)) {
        await waitForIssueStateLock(deadline, "Timed out waiting for the issue processing state lock.");
        continue;
      }
      throw error instanceof SyntaxError
        ? new Error("Issue processing lock is malformed and cannot be verified.")
        : error;
    }

    if (processIsAlive(existing.pid)) {
      if (Date.now() >= deadline) {
        throw new Error("Timed out waiting for the issue processing state lock.");
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      continue;
    }

    const releaseRecoveryGuard = await acquireRecoveryGuard(`${lockDir}.recovery`);
    try {
      let current: IssueStateLockOwner;
      try {
        current = parseIssueStateLock(JSON.parse(await readFile(ownerPath, "utf8")) as unknown);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
        if (isWindowsPathRace(error, platform)) {
          await waitForIssueStateLock(deadline, "Timed out waiting for the issue processing state lock.");
          continue;
        }
        throw error;
      }
      if (processIsAlive(current.pid)) {
        continue;
      }
      const stalePath = `${lockDir}.stale-${randomUUID()}`;
      try {
        await rename(lockDir, stalePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
        if (isWindowsPathRace(error, platform)) {
          await waitForIssueStateLock(deadline, "Timed out waiting for the issue processing state lock.");
          continue;
        }
        throw error;
      }
      await rm(stalePath, { recursive: true, force: true });
    } finally {
      await releaseRecoveryGuard();
    }
  }
}

export async function updateIssueProcessingState(
  workflowsDir: string,
  repository: string,
  projectKey: string,
  update: (state: IssueProcessingState) => IssueProcessingState,
): Promise<IssueProcessingState> {
  await mkdir(workflowsDir, { recursive: true, mode: 0o700 });
  const release = await acquireIssueStateLock(workflowsDir);
  try {
    const current = await readIssueProcessingState(workflowsDir, repository, projectKey);
    const next = validateIssueProcessingState(update(current), repository, projectKey);
    return await writeIssueProcessingState(workflowsDir, next);
  } finally {
    await release();
  }
}
