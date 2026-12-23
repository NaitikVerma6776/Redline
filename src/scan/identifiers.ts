import { isAbsolute, relative, resolve, win32 } from "node:path";

export function isIssueKey(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
}

export function issueEvidencePath(root: string, key: string): string {
  if (!isIssueKey(key)) throw new Error("Invalid issue identifier.");
  const path = resolve(root, key);
  const offset = relative(resolve(root), path);
  if (!offset || offset.startsWith("..") || isAbsolute(offset) || win32.isAbsolute(offset)) {
    throw new Error("Issue evidence path is outside its directory.");
  }
  return path;
}
