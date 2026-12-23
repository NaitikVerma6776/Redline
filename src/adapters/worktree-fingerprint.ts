import { createHash } from "node:crypto";
import { lstat, readFile, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { gitSubprocessEnvironment, runCommand } from "./process.js";

// Hash the complete working tree, including untracked and ignored files.
// Index changes are checked separately by the caller.
export async function worktreeFingerprint(root: string): Promise<string> {
  const list = async (args: string[]) => {
    const result = await runCommand("git", ["-C", root, ...args], {
      env: gitSubprocessEnvironment(), timeoutMs: 30_000,
    });
    if (result.exitCode !== 0 || result.timedOut) throw new Error("Cannot inventory worktree.");
    return result.stdout.split("\0").filter(Boolean);
  };
  const files = new Set([
    ...await list(["ls-tree", "-r", "--name-only", "-z", "HEAD"]),
    ...await list(["ls-files", "--cached", "--others", "--exclude-standard", "-z"]),
    ...await list(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]),
  ]);
  const canonical = await realpath(root);
  const hash = createHash("sha256");
  for (const file of [...files].sort()) {
    const path = resolve(root, file);
    const offset = relative(resolve(root), path);
    if (!offset || offset.startsWith("..") || isAbsolute(offset)) throw new Error("Unsafe worktree path.");
    let info;
    try { info = await lstat(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      hash.update(JSON.stringify([file, "missing"]));
      continue;
    }
    const parent = relative(canonical, await realpath(dirname(path)));
    if (parent.startsWith("..") || isAbsolute(parent)) throw new Error("Linked worktree directory.");
    const content = info.isSymbolicLink() ? Buffer.from(await readlink(path)) :
      info.isFile() ? await readFile(path) : null;
    if (!content) throw new Error("Unsupported worktree entry.");
    hash.update(JSON.stringify([file, info.isSymbolicLink() ? "link" : "file", info.mode & 0o777, content.length]));
    hash.update(content);
  }
  return hash.digest("hex");
}

export async function assertWorktreeFingerprint(root: string, expected: string): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(expected) || await worktreeFingerprint(root) !== expected) {
    throw new Error("Worktree changed after validation; refusing to proceed.");
  }
}
