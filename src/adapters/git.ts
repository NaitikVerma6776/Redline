import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { runCommand } from "./process.js";

export class GitSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitSafetyError";
  }
}

async function git(repo: string, args: readonly string[]): Promise<string> {
  const result = await runCommand("git", ["-C", repo, ...args], { timeoutMs: 30_000 });
  if (result.exitCode !== 0) {
    throw new GitSafetyError(result.stderr.trim() || result.stdout.trim() || `git ${args.join(" ")} failed`);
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

export async function changedFiles(repo: string): Promise<readonly string[]> {
  const output = await git(repo, ["diff", "--name-only"]);
  const untracked = await git(repo, ["ls-files", "--others", "--exclude-standard"]);
  return [...new Set([...output.split(/\r?\n/), ...untracked.split(/\r?\n/)].filter(Boolean))];
}

export async function removeIsolatedWorktree(options: {
  readonly repo: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly defaultBranch: string;
}): Promise<void> {
  assertIsolatedBranch(options.branch, options.defaultBranch);
  await runCommand("git", ["-C", options.repo, "worktree", "remove", "--force", options.worktreePath], {
    timeoutMs: 30_000,
  });
  await runCommand("git", ["-C", options.repo, "branch", "-D", options.branch], { timeoutMs: 15_000 });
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
}): Promise<string> {
  await assertRepoNotOnDefaultBranchForWrite(options.worktreePath);
  const files = await changedFiles(options.worktreePath);
  if (files.length > 0) {
    await git(options.worktreePath, ["add", "--", ...files]);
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
