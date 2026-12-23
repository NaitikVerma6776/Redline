import { assertWorktreeFingerprint } from "./worktree-fingerprint.js";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readlink, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gitSubprocessEnvironment, runCommand } from "./process.js";
import { redactSecrets } from "../log.js";

export class GitSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitSafetyError";
  }
}

async function git(repo: string, args: readonly string[]): Promise<string> {
  const result = await runCommand("git", ["-C", repo, ...args], {
    env: gitSubprocessEnvironment(),
    timeoutMs: 30_000,
  });
  if (result.exitCode !== 0) {
    throw new GitSafetyError(redactSecrets(result.stderr.trim() || result.stdout.trim() || `git ${args.join(" ")} failed`));
  }
  return result.stdout.trim();
}

export function assertIsolatedBranch(branch: string, defaultBranch: string): void {
  if (!branch || branch === defaultBranch || branch === "main" || branch === "master") {
    throw new GitSafetyError(
      `Refusing to modify default branch ${defaultBranch}. Use an isolated branch or worktree.`,
    );
  }
}

export async function currentBranch(repo: string): Promise<string> {
  return git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

export async function currentSha(repo: string): Promise<string> {
  return git(repo, ["rev-parse", "HEAD"]);
}

export interface RemoteDefaultBranch {
  readonly branch: string;
  readonly sha: string;
}

export interface IgnoredFileSnapshotEntry {
  readonly sha256: string;
  readonly lines: number;
  readonly mode: number;
}

export type IgnoredFileSnapshot = Readonly<Record<string, IgnoredFileSnapshotEntry>>;

async function ignoredFileState(repo: string, file: string): Promise<IgnoredFileSnapshotEntry> {
  const path = join(repo, file);
  const metadata = await lstat(path);
  let content: Buffer;
  let kind: "file" | "symlink";
  if (metadata.isFile()) {
    content = await readFile(path);
    kind = "file";
  } else if (metadata.isSymbolicLink()) {
    content = Buffer.from(await readlink(path), "utf8");
    kind = "symlink";
  } else {
    throw new GitSafetyError(`Unable to safely inspect ignored path ${file}.`);
  }
  const sha256 = createHash("sha256").update(kind).update("\0").update(content).digest("hex");
  return {
    sha256,
    lines: kind === "symlink"
      ? 1
      : content.includes(0) ? content.length : content.toString("utf8").split(/\r?\n/).length,
    mode: metadata.mode & 0o777,
  };
}

export async function snapshotIgnoredFiles(repo: string): Promise<IgnoredFileSnapshot> {
  const output = await git(repo, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]);
  const files = output.split("\0").filter(Boolean);
  const snapshot = Object.create(null) as Record<string, IgnoredFileSnapshotEntry>;
  for (const file of files) {
    snapshot[file] = await ignoredFileState(repo, file);
  }
  return snapshot;
}

interface IgnoredFileChange {
  readonly file: string;
  readonly before: IgnoredFileSnapshotEntry | undefined;
  readonly after: IgnoredFileSnapshotEntry | undefined;
}

async function ignoredFileChanges(
  repo: string,
  before: IgnoredFileSnapshot,
): Promise<readonly IgnoredFileChange[]> {
  const after = await snapshotIgnoredFiles(repo);
  const files = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...files]
    .map((file) => ({ file, before: before[file], after: after[file] }))
    .filter(
      (change) =>
        change.before?.sha256 !== change.after?.sha256 ||
        change.before?.mode !== change.after?.mode,
    );
}

export function parseRemoteDefaultBranchOutput(output: string): RemoteDefaultBranch {
  const lines = output.split(/\r?\n/);
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  if (lines.length !== 2) {
    throw new GitSafetyError("Unable to verify the remote default branch reference.");
  }

  let branch: string | null = null;
  let sha: string | null = null;
  for (const line of lines) {
    const symref = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/.exec(line);
    if (symref && branch === null) {
      branch = symref[1] ?? null;
      continue;
    }
    const shaMatch = /^([0-9a-fA-F]{40})\s+HEAD$/.exec(line);
    if (shaMatch && sha === null) {
      sha = shaMatch[1] ?? null;
      continue;
    }
    throw new GitSafetyError("Unable to verify the remote default branch reference.");
  }
  if (!branch || !sha) {
    throw new GitSafetyError("Unable to verify the remote default branch reference.");
  }
  return { branch, sha: sha.toLowerCase() };
}

export async function readRemoteDefaultBranch(
  repo: string,
  remote = "origin",
): Promise<RemoteDefaultBranch> {
  const output = await git(repo, ["ls-remote", "--symref", remote, "HEAD"]);
  const result = parseRemoteDefaultBranchOutput(output);
  await git(repo, ["check-ref-format", `refs/heads/${result.branch}`]);
  return result;
}

export async function verifyRemoteDefaultBranch(
  repo: string,
  expected: RemoteDefaultBranch,
  remote = "origin",
): Promise<RemoteDefaultBranch> {
  const current = await readRemoteDefaultBranch(repo, remote);
  if (current.branch !== expected.branch) {
    throw new GitSafetyError(
      `Remote default branch changed from ${expected.branch} to ${current.branch}.`,
    );
  }
  if (current.sha !== expected.sha) {
    throw new GitSafetyError(
      `Remote default branch ${expected.branch} changed unexpectedly from ${expected.sha} to ${current.sha}.`,
    );
  }
  return current;
}

export async function verifyPublishedCommit(repo: string, branch: string, expected: string): Promise<void> {
  const ref = `refs/heads/${branch}`;
  await git(repo, ["check-ref-format", ref]);
  const output = await git(repo, ["ls-remote", "--refs", "origin", ref]);
  const match = /^([0-9a-f]{40})\s+(refs\/heads\/\S+)$/i.exec(output);
  if (!match || match[2] !== ref || match[1]?.toLowerCase() !== expected.toLowerCase()) {
    throw new GitSafetyError("The published fix branch no longer matches the validated commit.");
  }
}

export async function defaultBranchName(repo: string): Promise<string> {
  try {
    const remoteHead = await git(repo, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
    return remoteHead.replace("refs/remotes/origin/", "");
  } catch {
    return "main";
  }
}

export async function assertRepoNotOnDefaultBranchForWrite(repo: string): Promise<void> {
  const branch = await currentBranch(repo);
  const defaultBranch = await defaultBranchName(repo);
  assertIsolatedBranch(branch, defaultBranch);
}

export async function createIsolatedWorktree(options: {
  readonly repo: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly startPoint: string;
  readonly defaultBranch: string;
}): Promise<{ branch: string; worktreePath: string; startSha: string }> {
  assertIsolatedBranch(options.branch, options.defaultBranch);
  await mkdir(dirname(options.worktreePath), { recursive: true });
  const startSha = await git(options.repo, ["rev-parse", options.startPoint]);
  await git(options.repo, [
    "worktree",
    "add",
    "-b",
    options.branch,
    options.worktreePath,
    options.startPoint,
  ]);
  const branch = await currentBranch(options.worktreePath);
  assertIsolatedBranch(branch, options.defaultBranch);
  return { branch, worktreePath: options.worktreePath, startSha };
}

async function gitPaths(repo: string, args: readonly string[]): Promise<string[]> {
  const result = await runCommand("git", ["-C", repo, ...args], {
    env: gitSubprocessEnvironment(), timeoutMs: 30_000,
  });
  if (result.exitCode !== 0 || result.timedOut) throw new GitSafetyError("Cannot inventory worktree paths.");
  return result.stdout.split("\0").filter(Boolean);
}

export async function changedFiles(
  repo: string,
  ignoredFilesBefore?: IgnoredFileSnapshot,
): Promise<readonly string[]> {
  const output = await gitPaths(repo, ["diff", "--no-renames", "--name-only", "-z"]);
  const untracked = await gitPaths(repo, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const ignoredChanges = ignoredFilesBefore === undefined
    ? []
    : (await ignoredFileChanges(repo, ignoredFilesBefore)).map((change) => change.file);
  return [...new Set([...output, ...untracked, ...ignoredChanges])];
}

export async function stagedFiles(repo: string): Promise<readonly string[]> {
  return gitPaths(repo, ["diff", "--cached", "--no-renames", "--name-only", "-z"]);
}

export async function diffSize(
  repo: string,
  ignoredFilesBefore?: IgnoredFileSnapshot,
): Promise<{
  readonly files: readonly string[];
  readonly additions: number;
  readonly deletions: number;
  readonly untracked: readonly string[];
  readonly ignored: readonly string[];
}> {
  const numstat = await git(repo, ["diff", "--no-renames", "--numstat"]);
  const files = new Set<string>();
  let additions = 0;
  let deletions = 0;
  for (const line of numstat.split(/\r?\n/).filter(Boolean)) {
    const [added, deleted, file = ""] = line.split("\t");
    if (file) {
      files.add(file);
    }
    if (added === "-" || deleted === "-") {
      let baseSize = 0;
      let worktreeSize = 0;
      try {
        baseSize = Number(await git(repo, ["cat-file", "-s", `HEAD:${file}`]));
      } catch {
        baseSize = 0;
      }
      try {
        worktreeSize = (await stat(join(repo, file))).size;
      } catch {
        worktreeSize = 0;
      }
      additions += Math.max(baseSize, worktreeSize);
    } else if (/^\d+$/.test(added ?? "")) {
      additions += Number(added);
    }
    if (deleted !== "-" && /^\d+$/.test(deleted ?? "")) {
      deletions += Number(deleted);
    }
  }
  const untracked = await git(repo, ["ls-files", "--others", "--exclude-standard"]);
  const untrackedFiles = untracked.split(/\r?\n/).filter(Boolean);
  for (const file of untrackedFiles) {
    files.add(file);
    try {
      const content = await readFile(join(repo, file));
      additions += content.includes(0) ? content.length : content.toString("utf8").split(/\r?\n/).length;
    } catch {
      // Deleted or unreadable untracked entries do not add measurable lines.
    }
  }
  const ignoredChanges = ignoredFilesBefore === undefined
    ? []
    : await ignoredFileChanges(repo, ignoredFilesBefore);
  for (const change of ignoredChanges) {
    files.add(change.file);
    if (change.before) {
      deletions += change.before.lines;
    }
    if (change.after) {
      additions += change.after.lines;
      untrackedFiles.push(change.file);
    }
  }
  return {
    files: [...files],
    additions,
    deletions,
    untracked: untrackedFiles,
    ignored: ignoredChanges.map((change) => change.file),
  };
}

export async function addedDiffLines(repo: string): Promise<string> {
  return git(repo, ["diff", "--no-ext-diff", "--no-renames", "--unified=0"]);
}

export async function removeIsolatedWorktree(options: {
  readonly repo: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly defaultBranch: string;
}): Promise<void> {
  assertIsolatedBranch(options.branch, options.defaultBranch);
  await runCommand("git", ["-C", options.repo, "worktree", "remove", "--force", options.worktreePath], {
    env: gitSubprocessEnvironment(),
    timeoutMs: 30_000,
  });
  await runCommand("git", ["-C", options.repo, "branch", "-D", options.branch], {
    env: gitSubprocessEnvironment(),
    timeoutMs: 15_000,
  });
}

export async function assertWorktreeReady(options: {
  readonly repo: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly defaultBranch: string;
}): Promise<void> {
  assertIsolatedBranch(options.branch, options.defaultBranch);
  const listed = await git(options.repo, ["worktree", "list", "--porcelain"]);
  const normalized = options.worktreePath.replace(/\\/g, "/").toLowerCase();
  const found = listed
    .split(/\r?\n/)
    .some((line) => line.startsWith("worktree ") && line.slice(9).replace(/\\/g, "/").toLowerCase() === normalized);
  if (!found) {
    throw new GitSafetyError("The isolated worktree is missing.");
  }
  const branch = await currentBranch(options.worktreePath);
  if (branch !== options.branch) {
    throw new GitSafetyError(`Worktree is on ${branch}, expected ${options.branch}.`);
  }
  assertIsolatedBranch(branch, options.defaultBranch);
}

export async function commitIsolatedChanges(options: {
  readonly worktreePath: string;
  readonly defaultBranch: string;
  readonly message: string;
  readonly expectedFingerprint: string;
}): Promise<string> {
  await assertRepoNotOnDefaultBranchForWrite(options.worktreePath);
  await assertWorktreeFingerprint(options.worktreePath, options.expectedFingerprint);
  const files = await changedFiles(options.worktreePath);
  if (files.length > 0) {
    await git(options.worktreePath, ["add", "--", ...files]);
    await assertWorktreeFingerprint(options.worktreePath, options.expectedFingerprint);
    if ((await git(options.worktreePath, ["diff", "--name-only"])).length ||
        (await git(options.worktreePath, ["ls-files", "--others", "--exclude-standard"])).length) {
      throw new GitSafetyError("Worktree changed while staging; refusing to commit.");
    }
    await git(options.worktreePath, ["commit", "-m", options.message]);
  }
  return currentSha(options.worktreePath);
}

export async function pushIsolatedBranch(options: {
  readonly worktreePath: string;
  readonly branch: string;
  readonly defaultBranch: string;
}): Promise<void> {
  assertIsolatedBranch(options.branch, options.defaultBranch);
  const branch = await currentBranch(options.worktreePath);
  assertIsolatedBranch(branch, options.defaultBranch);
  if (branch !== options.branch) {
    throw new GitSafetyError(`Refusing to push ${branch}; expected isolated branch ${options.branch}.`);
  }
  await git(options.worktreePath, ["push", "-u", "origin", options.branch]);
}
