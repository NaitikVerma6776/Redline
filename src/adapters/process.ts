import { realpathSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, isAbsolute, join } from "node:path";

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export function windowsSystemExecutable(name: "powershell.exe" | "taskkill.exe"): string {
  if (process.platform !== "win32") {
    throw new Error("Windows system executables are only available on Windows.");
  }
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot)) {
    throw new Error("Unable to determine the trusted Windows system directory.");
  }

  const systemDirectory = realpathSync.native(join(systemRoot, "System32"));
  const systemExecutablePath =
    name === "powershell.exe" ? join(systemDirectory, "WindowsPowerShell", "v1.0", name) : join(systemDirectory, name);
  const expectedExecutableDirectory = realpathSync.native(dirname(systemExecutablePath));
  const executablePath = realpathSync.native(systemExecutablePath);
  if (
    dirname(executablePath).toLowerCase() !== expectedExecutableDirectory.toLowerCase() ||
    !statSync(executablePath).isFile()
  ) {
    throw new Error(`Unable to resolve ${name} from the Windows system directory.`);
  }
  return executablePath;
}

export function stopProcessTree(pid: number | undefined): Promise<void> {
  if (!pid) {
    return Promise.resolve();
  }
  if (process.platform === "win32") {
    return new Promise((resolve, reject) => {
      const taskkill = windowsSystemExecutable("taskkill.exe");
      const killer = spawn(taskkill, ["/pid", String(pid), "/t", "/f"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("close", () => resolve());
      killer.on("error", reject);
    });
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // The process may already have exited.
  }
  return Promise.resolve();
}

export function runCommand(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  } = {},
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;
    let treeStopped = Promise.resolve();
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            treeStopped = stopProcessTree(child.pid);
          }, options.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error) => {
      if (timer) {
        clearTimeout(timer);
      }
      reject(error);
    });
    child.on("close", (code) => {
      if (timer) {
        clearTimeout(timer);
      }
      void treeStopped.then(() => {
        resolve({
          exitCode: timedOut ? (code && code !== 0 ? code : 1) : (code ?? 1),
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
          timedOut,
        });
      }, reject);
    });
  });
}
