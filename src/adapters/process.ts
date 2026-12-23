import { realpathSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, isAbsolute, join } from "node:path";
import { BoundedOutput, CommandOutputLimitError, STDOUT_LIMIT, STDERR_LIMIT } from "./bounded-output.js";

const SUBPROCESS_ENV_KEYS = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "SystemDrive",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "HOME",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "ProgramFiles",
  "PROGRAMFILES(X86)",
  "ProgramFiles(x86)",
  "COMMONPROGRAMFILES",
  "CommonProgramFiles",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "USERNAME",
  "USER",
  "LANG",
  "LC_ALL",
  "TERM",
  "CI",
] as const;

const GIT_AUTH_ENV_KEYS = new Set(["ssh_auth_sock", "git_ssh"]);

export function minimalSubprocessEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allowed = new Set(SUBPROCESS_ENV_KEYS.map((key) => key.toLowerCase()));
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && allowed.has(key.toLowerCase())) {
      environment[key] = value;
    }
  }
  return environment;
}

// gh may need its own token or the OS credential store. Do not pass
// provider, Sonar, application, or unrelated credentials to this process.
export function githubCliEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allowed = new Set([
    "path", "pathext", "systemroot", "systemdrive", "windir", "comspec", "temp", "tmp",
    "userprofile", "homedrive", "homepath", "home", "appdata", "localappdata",
    "gh_token", "github_token",
  ]);
  return Object.fromEntries(Object.entries(base).filter(
    ([key, value]) => value !== undefined && allowed.has(key.toLowerCase()),
  ));
}

export function testSubprocessEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return minimalSubprocessEnvironment(base);
}

export function gitSubprocessEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const environment = minimalSubprocessEnvironment(base);
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && GIT_AUTH_ENV_KEYS.has(key.toLowerCase())) {
      environment[key] = value;
    }
  }
  return environment;
}

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export function windowsSystemExecutable(name: "powershell.exe"): string {
  if (process.platform !== "win32") {
    throw new Error("Windows system executables are only available on Windows.");
  }
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot)) {
    throw new Error("Unable to determine the trusted Windows system directory.");
  }

  const systemDirectory = realpathSync.native(join(systemRoot, "System32"));
  const systemExecutablePath = join(systemDirectory, "WindowsPowerShell", "v1.0", name);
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

export interface StopProcessTreeOptions {
  readonly timeoutMs?: number;
  readonly expectedStartedAt?: string;
}

export const DEFAULT_STOP_PROCESS_TIMEOUT_MS = 5_000;

export class CommandTimeoutCleanupError extends AggregateError {
  readonly timedOut = true;

  constructor(timeoutMs: number, cleanupError: unknown) {
    const cleanupMessage = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
    super(
      [new Error(`Command timed out after ${timeoutMs}ms.`), cleanupError],
      `Command timed out after ${timeoutMs}ms, and owned-process cleanup failed: ${cleanupMessage}`,
    );
    this.name = "CommandTimeoutCleanupError";
  }
}

export function stopProcessTree(
  pid: number | undefined,
  options: StopProcessTreeOptions = {},
): Promise<void> {
  if (!pid) {
    return Promise.resolve();
  }
  if (process.platform === "win32") {
    if (!options.expectedStartedAt) {
      return Promise.reject(new Error(`Refusing to stop Windows process ${pid} without a verified creation identity.`));
    }
    const expectedStartedAt = options.expectedStartedAt;
    return import("./process-tree.js").then(({ stopVerifiedWindowsProcessTree }) =>
      stopVerifiedWindowsProcessTree(pid, expectedStartedAt, options.timeoutMs ?? DEFAULT_STOP_PROCESS_TIMEOUT_MS),
    );
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // The process may already have exited.
  }
  return Promise.resolve();
}

// Unix commands use a separate process group. Windows commands use a Job
// Object through runOwnedWindowsCommand so cleanup stays tied to owned handles.
function stopCommandTree(pid: number | undefined): Promise<void> {
  if (!pid || process.platform === "win32") return stopProcessTree(pid);
  try {
    process.kill(-pid, "SIGKILL");
    return Promise.resolve();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
      ? Promise.resolve() : Promise.reject(error);
  }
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
  if (process.platform === "win32") {
    return runOwnedWindowsCommand(command, args, options);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    const stdout = new BoundedOutput(STDOUT_LIMIT);
    const stderr = new BoundedOutput(STDERR_LIMIT);
    let timedOut = false;
    let settled = false;
    let treeStopped = Promise.resolve();
    const finishResolve = (result: CommandResult) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };
    const finishReject = (error: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    };
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            if (stoppingForLimit) return;
            timedOut = true;
            treeStopped = stopCommandTree(child.pid);
            treeStopped.catch((error) => {
              finishReject(timedOut
                ? new CommandTimeoutCleanupError(options.timeoutMs ?? 0, error)
                : error);
            });
          }, options.timeoutMs);

    let stoppingForLimit = false;
    const capture = (output: BoundedOutput, chunk: Buffer) => {
      output.push(chunk);
      if (output.truncated && !stoppingForLimit) {
        stoppingForLimit = true;
        treeStopped = stopCommandTree(child.pid);
        void treeStopped.catch(() => undefined);
      }
    };
    child.stdout.on("data", (chunk: Buffer) => capture(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => capture(stderr, chunk));
    child.on("error", (error) => {
      if (timer) {
        clearTimeout(timer);
      }
      finishReject(error);
    });
    child.on("close", (code) => {
      if (timer) {
        clearTimeout(timer);
      }
      void treeStopped.then(() => {
        if (stdout.truncated || stderr.truncated) {
          finishReject(new CommandOutputLimitError(code, timedOut));
          return;
        }
        finishResolve({
          exitCode: timedOut ? (code && code !== 0 ? code : 1) : (code ?? 1),
          stdout: stdout.buffer().toString("utf8"),
          stderr: stderr.buffer().toString("utf8"),
          timedOut,
        });
      }, (error: unknown) => {
        if (stoppingForLimit) {
          finishReject(new AggregateError([new CommandOutputLimitError(code, timedOut), error],
            "Subprocess output exceeded its limit and process cleanup failed."));
        } else finishReject(error);
      });
    });
  });
}

async function runOwnedWindowsCommand(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  },
): Promise<CommandResult> {
  // The helper assigns the exact CreateProcess handle to a kill-on-close Job
  // Object. This owns detached descendants without asking taskkill to act on a
  // PID that could have exited or been reused.
  const { spawnOwnedProcess } = await import("./owned-process.js");
  const child = await spawnOwnedProcess(command, args, options);
  const stdout = new BoundedOutput(STDOUT_LIMIT);
  const stderr = new BoundedOutput(STDERR_LIMIT);
  let timedOut = false;
  let stoppingForLimit = false;
  return new Promise((resolve, reject) => {
    let settled = false;
    let cleanup: Promise<void> | null = null;
    let exitCode: number | null = null;
    let cleanupFailureReported = false;
    const finishResolve = (result: CommandResult) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    const finishReject = (error: unknown) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    };
    const startCleanup = () => {
      if (cleanup) {
        return cleanup;
      }
      cleanup = child.close().catch((error: unknown) => {
        if (timedOut) {
          cleanupFailureReported = true;
          finishReject(new CommandTimeoutCleanupError(options.timeoutMs ?? 0, error));
        } else if (stoppingForLimit) {
          cleanupFailureReported = true;
          finishReject(new AggregateError(
            [new CommandOutputLimitError(exitCode, timedOut), error],
            "Subprocess output exceeded its limit and owned-process cleanup failed.",
          ));
        }
        throw error;
      });
      void cleanup.catch(() => undefined);
      return cleanup;
    };
    const timer = options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          void startCleanup();
        }, options.timeoutMs);
    let stdoutEnded = false;
    let stderrEnded = false;
    const maybeFinish = () => {
      const completedCode = exitCode;
      if (!stdoutEnded || !stderrEnded || completedCode === null) {
        return;
      }
      if (timer) clearTimeout(timer);
      void (cleanup ?? Promise.resolve()).then(() => {
        if (stdout.truncated || stderr.truncated) {
          finishReject(new CommandOutputLimitError(completedCode, timedOut));
          return;
        }
        finishResolve({
          exitCode: timedOut ? (completedCode !== 0 ? completedCode : 1) : completedCode,
          stdout: stdout.buffer().toString("utf8"),
          stderr: stderr.buffer().toString("utf8"),
          timedOut,
        });
      }, (error: unknown) => {
        const failure = cleanupFailureReported ? null : timedOut
          ? new CommandTimeoutCleanupError(options.timeoutMs ?? 0, error)
          : error;
        if (failure) finishReject(failure);
      });
    };
    const capture = (output: BoundedOutput, chunk: Buffer) => {
      output.push(chunk);
      if (output.truncated && !stoppingForLimit) {
        stoppingForLimit = true;
        void startCleanup();
      }
    };
    child.stdout.on("data", (chunk: Buffer) => capture(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => capture(stderr, chunk));
    child.stdout.on("end", () => {
      stdoutEnded = true;
      maybeFinish();
    });
    child.stderr.on("end", () => {
      stderrEnded = true;
      maybeFinish();
    });
    void child.exit.then((code) => {
      exitCode = code ?? 1;
      maybeFinish();
    }, (error: unknown) => {
      if (timer) clearTimeout(timer);
      finishReject(error);
    });
  });
}
