import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

// Requires a runtime directory protected by OS permissions/Windows ACLs.
// Path checks cannot prevent a privileged writer replacing a parent concurrently.
export async function writePrivateAtomic(filePath: string, contents: string): Promise<void> {
  const directory = resolve(dirname(filePath));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const canonical = await realpath(directory);
  const normalize = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  if (normalize(canonical) !== normalize(directory) || !(await lstat(directory)).isDirectory()) {
    throw new Error("Private state directory must be a real directory without links.");
  }
  const temporary = join(directory, `.nightshift-${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  let closed = false;
  let replaced = false;
  try {
    await handle.writeFile(contents, "utf8");
    await handle.close();
    closed = true;
    await rename(temporary, filePath);
    replaced = true;
  } finally {
    try {
      if (!closed) await handle.close();
    } finally {
      if (!replaced) {
        try {
          await unlink(temporary);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    }
  }
}
