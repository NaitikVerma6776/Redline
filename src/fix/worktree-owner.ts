import { access, readFile } from "node:fs/promises";
import { writePrivateAtomic } from "../private-file.js";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import {
  currentBranch,
  currentSha,
  type IgnoredFileSnapshot,
  type IgnoredFileSnapshotEntry,
} from "../adapters/git.js";
import { gitSubprocessEnvironment, runCommand } from "../adapters/process.js";
import { redactSecrets, serializePrivateState } from "../log.js";

export interface WorktreeOwner {
  readonly workflowId: string;
  readonly issueKey: string;
  readonly repoPath: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly baseSha: string;
  readonly lastAttemptId: string | null;
  readonly lastEvidenceDir: string | null;
  readonly trackedProcesses: readonly TrackedProcessRecord[];
  readonly ignoredFilesBefore: IgnoredFileSnapshot | null;
}

export interface TrackedProcessRecord {
  readonly pid: number;
  readonly startedAt: string;
}

export interface WorktreeLocation {
  readonly workflowId: string;
  readonly issueKey: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly ownerPath: string;
}

export function sanitizePathId(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9._-]/g, "-");
  if (!sanitized) {
    throw new Error("A workflow or issue identifier is empty after sanitizing.");
  }
  return sanitized;
}

export function stableIssueId(issueKey: string): string {
  const readable = sanitizePathId(issueKey).slice(0, 40);
  const digest = createHash("sha256").update(issueKey).digest("hex").slice(0, 12);
  return `${readable}-${digest}`;
}

export function issueFixBranch(issueKey: string): string {
  return `redline/fix-${stableIssueId(issueKey)}`;
}

export function worktreeLocation(worktreeRoot: string, workflowId: string, issueKey: string): WorktreeLocation {
  const workflowDir = join(worktreeRoot, stableIssueId(issueKey));
  const name = "redline-fix";
  return {
    workflowId,
    issueKey,
    branch: issueFixBranch(issueKey),
    worktreePath: join(workflowDir, name),
    ownerPath: join(workflowDir, `${name}.owner.json`),
  };
}

export function normalizeFsPath(value: string): string {
  const resolved = resolve(value).replace(/\\/g, "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function parseIgnoredFileSnapshot(value: unknown): IgnoredFileSnapshot | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const parsed = Object.create(null) as Record<string, IgnoredFileSnapshotEntry>;
  for (const [file, entry] of Object.entries(value)) {
    if (
      !file ||
      file.startsWith("/") ||
      /^[A-Za-z]:/.test(file) ||
      file.split(/[\\/]/).includes("..") ||
      typeof entry !== "object" ||
      entry === null ||
      !("sha256" in entry) ||
      typeof entry.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(entry.sha256) ||
      !("lines" in entry) ||
      typeof entry.lines !== "number" ||
      !Number.isSafeInteger(entry.lines) ||
      entry.lines < 0 ||
      !("mode" in entry) ||
      typeof entry.mode !== "number" ||
      !Number.isSafeInteger(entry.mode) ||
      entry.mode < 0 ||
      entry.mode > 0o777
    ) {
      return null;
    }
    parsed[file] = { sha256: entry.sha256, lines: entry.lines, mode: entry.mode };
  }
  return parsed;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function git(repo: string, args: readonly string[]): Promise<string> {
  const result = await runCommand("git", ["-C", repo, ...args], {
    env: gitSubprocessEnvironment(),
    timeoutMs: 30_000,
  });
  if (result.exitCode !== 0) {
    throw new Error(redactSecrets(result.stderr.trim() || result.stdout.trim() || `git ${args.join(" ")} failed`));
  }
  return result.stdout.trim();
}

export async function readWorktreeOwner(ownerPath: string): Promise<WorktreeOwner | null> {
  try {
    const parsed = JSON.parse(await readFile(ownerPath, "utf8")) as Partial<WorktreeOwner>;
    if (
      typeof parsed.workflowId !== "string" ||
      typeof parsed.issueKey !== "string" ||
      typeof parsed.repoPath !== "string" ||
      typeof parsed.branch !== "string" ||
      typeof parsed.worktreePath !== "string" ||
      typeof parsed.baseSha !== "string"
    ) {
      return null;
    }
    const hasIgnoredFilesBefore = Object.prototype.hasOwnProperty.call(parsed, "ignoredFilesBefore");
    const ignoredFilesBefore = parsed.ignoredFilesBefore === null
      ? null
      : parseIgnoredFileSnapshot(parsed.ignoredFilesBefore);
    if (hasIgnoredFilesBefore && parsed.ignoredFilesBefore !== null && ignoredFilesBefore === null) {
      return null;
    }
    return {
      workflowId: parsed.workflowId,
      issueKey: parsed.issueKey,
      repoPath: parsed.repoPath,
      branch: parsed.branch,
      worktreePath: parsed.worktreePath,
      baseSha: parsed.baseSha,
      lastAttemptId: typeof parsed.lastAttemptId === "string" ? parsed.lastAttemptId : null,
      lastEvidenceDir: typeof parsed.lastEvidenceDir === "string" ? parsed.lastEvidenceDir : null,
      trackedProcesses: Array.isArray(parsed.trackedProcesses)
        ? parsed.trackedProcesses.filter(
            (item): item is TrackedProcessRecord =>
              Boolean(item) && typeof item.pid === "number" && typeof item.startedAt === "string",
          )
        : [],
      ignoredFilesBefore: hasIgnoredFilesBefore ? ignoredFilesBefore : null,
    };
  } catch {
    return null;
  }
}

export async function writeWorktreeOwner(ownerPath: string, owner: WorktreeOwner): Promise<void> {
  const serialized = serializePrivateState(owner);
  await writePrivateAtomic(ownerPath, serialized + "\n");
}

export async function assertOwnedWorktree(options: {
  readonly repoPath: string;
  readonly location: WorktreeLocation;
  readonly owner: WorktreeOwner;
  readonly defaultBranch: string;
}): Promise<void> {
  const { location, owner } = options;
  if (owner.issueKey !== location.issueKey) {
    throw new Error("Refusing to adopt a worktree owned by another issue.");
  }
  if (normalizeFsPath(owner.worktreePath) !== normalizeFsPath(location.worktreePath)) {
    throw new Error("Refusing to adopt a worktree whose recorded path does not match.");
  }
  if (normalizeFsPath(owner.repoPath) !== normalizeFsPath(options.repoPath)) {
    throw new Error("Refusing to adopt a worktree that belongs to a different repository.");
  }
  if (owner.branch !== location.branch) {
    throw new Error("Refusing to adopt a worktree whose recorded branch does not match.");
  }
  if (!(await exists(location.worktreePath))) {
    throw new Error("The owned worktree path is missing.");
  }

  const listed = await git(options.repoPath, ["worktree", "list", "--porcelain"]);
  const found = listed.split(/\r?\n/).some((line) => {
    if (!line.startsWith("worktree ")) {
      return false;
    }
    return normalizeFsPath(line.slice("worktree ".length)) === normalizeFsPath(location.worktreePath);
  });
  if (!found) {
    throw new Error("Refusing to adopt a directory that is not a registered worktree of this repository.");
  }

  const commonDir = await git(location.worktreePath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const repoCommonDir = await git(options.repoPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (normalizeFsPath(commonDir) !== normalizeFsPath(repoCommonDir)) {
    throw new Error("Refusing to adopt a worktree from a different repository.");
  }

  const branch = await currentBranch(location.worktreePath);
  if (branch !== location.branch || branch === options.defaultBranch || branch === "main" || branch === "master") {
    throw new Error(`Refusing to adopt a worktree on unexpected branch ${branch}.`);
  }
  const sha = await currentSha(location.worktreePath);
  if (!sha) {
    throw new Error("The owned worktree has no readable commit.");
  }
}
