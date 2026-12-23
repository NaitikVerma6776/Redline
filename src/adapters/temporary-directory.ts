import { redactSecrets } from "../log.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TemporaryCleanupOptions {
  readonly remove?: (path: string) => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
}

// Windows can retain a file handle briefly after a child exits. Retry only
// recognized filesystem races, with a bounded delay and an explicit failure.
export async function removeTemporaryDirectory(path: string, options: TemporaryCleanupOptions = {}): Promise<void> {
  const remove = options.remove ?? ((target: string) => rm(target, { recursive: true, force: true }));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      await remove(path);
      return;
    } catch (error) {
      const code = error && typeof error === "object" ? (error as NodeJS.ErrnoException).code : undefined;
      if (attempt >= 3 || !["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"].includes(code ?? "")) {
        throw new Error("Temporary diagnostic directory cleanup could not be verified.");
      }
      await sleep(25 * 2 ** attempt);
    }
  }
}

// A cleanup failure must not replace the primary error or discard a successful
// result. Report it without including potentially sensitive paths or messages.
export async function withCleanup<T>(
  use: () => Promise<T>,
  cleanup: () => Promise<void>,
  report: (message: string) => void = message => console.error(message),
): Promise<T> {
  let result: T;
  try {
    result = await use();
  } catch (primary) {
    try { await cleanup(); } catch (secondary) {
      const detail = redactSecrets(primary instanceof Error ? primary.message : String(primary));
      throw new AggregateError([primary, secondary], "Operation failed: " + detail + "; temporary cleanup also failed.");
    }
    throw primary;
  }
  try { await cleanup(); } catch {
    report("Nightshift temporary cleanup failed; inspect the private runtime directory.");
  }
  return result;
}

export async function withTemporaryDirectory<T>(prefix: string, use: (path: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  return withCleanup(() => use(directory), () => removeTemporaryDirectory(directory));
}
