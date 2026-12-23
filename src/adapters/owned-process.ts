import { spawn, type ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { windowsSystemExecutable } from "./process.js";
import {
  JOB_HELPER_CLEANUP_FAILURE,
  closeHelperProcess,
  type HelperCloseOptions,
  type HelperProcess,
} from "./process-tree.js";

export interface OwnedProcess {
  readonly pid: number;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly exit: Promise<number | null>;
  close(): Promise<void>;
}

const WINDOWS_JOB_SPAWN_SCRIPT = `
$ErrorActionPreference = 'Stop'
$argList = @()
if ($null -ne $spec.args) { $argList = @($spec.args) }
$cwd = $null
if ($spec.cwd) { $cwd = [string]$spec.cwd }
Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

public static class RedlineOwnedSpawn {
  [StructLayout(LayoutKind.Sequential)]
  public struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    public bool bInheritHandle;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpInfo, uint cb);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CreatePipe(out IntPtr hReadPipe, out IntPtr hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, int nSize);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetHandleInformation(IntPtr hObject, int dwMask, int dwFlags);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr CreateFile(string lpFileName, uint dwDesiredAccess, uint dwShareMode, ref SECURITY_ATTRIBUTES lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CreateProcess(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint ResumeThread(IntPtr hThread);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  const uint CREATE_SUSPENDED = 0x00000004;
  const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
  const uint CREATE_NO_WINDOW = 0x08000000;
  const int STARTF_USESTDHANDLES = 0x00000100;
  const int STARTF_USESHOWWINDOW = 0x00000001;
  const int HANDLE_FLAG_INHERIT = 0x00000001;
  const uint GENERIC_READ = 0x80000000;
  const uint FILE_SHARE_READ = 0x00000001;
  const uint FILE_SHARE_WRITE = 0x00000002;
  const uint OPEN_EXISTING = 3;
  const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  const uint INFINITE = 0xFFFFFFFF;

  static string Quote(string arg) {
    if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\\t', '"' }) < 0) {
      return arg;
    }
    var sb = new StringBuilder();
    sb.Append('"');
    int backslashes = 0;
    foreach (char c in arg) {
      if (c == '\\\\') {
        backslashes += 1;
        continue;
      }
      if (c == '"') {
        sb.Append('\\\\', backslashes * 2 + 1);
        sb.Append('"');
        backslashes = 0;
        continue;
      }
      if (backslashes > 0) {
        sb.Append('\\\\', backslashes);
        backslashes = 0;
      }
      sb.Append(c);
    }
    if (backslashes > 0) {
      sb.Append('\\\\', backslashes * 2);
    }
    sb.Append('"');
    return sb.ToString();
  }

  static string ResolveExecutable(string command) {
    if (string.IsNullOrWhiteSpace(command)) {
      throw new InvalidOperationException("CreateProcess command was empty");
    }
    if (Path.IsPathRooted(command) || command.IndexOf(Path.DirectorySeparatorChar) >= 0 || command.IndexOf(Path.AltDirectorySeparatorChar) >= 0) {
      return Path.GetFullPath(command);
    }
    string path = Environment.GetEnvironmentVariable("PATH") ?? "";
    string[] extensions = Path.HasExtension(command)
      ? new string[] { "" }
      : (Environment.GetEnvironmentVariable("PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").Split(';');
    foreach (string directory in path.Split(Path.PathSeparator)) {
      if (string.IsNullOrWhiteSpace(directory)) continue;
      foreach (string extension in extensions) {
        string candidate = Path.Combine(directory, command + extension);
        if (File.Exists(candidate)) return Path.GetFullPath(candidate);
      }
    }
    throw new FileNotFoundException("CreateProcess executable was not found on PATH");
  }

  static void CopyPipe(IntPtr handle, Stream output) {
    using (var input = new FileStream(new SafeFileHandle(handle, true), FileAccess.Read, 4096, false)) {
      input.CopyTo(output);
      output.Flush();
    }
  }

  public static int Run(string command, string[] args, string cwd, int parentPid) {
    var job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) {
      throw new InvalidOperationException("CreateJobObject failed");
    }
    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    int size = Marshal.SizeOf(info);
    IntPtr infoPtr = Marshal.AllocHGlobal(size);
    Marshal.StructureToPtr(info, infoPtr, false);
    if (!SetInformationJobObject(job, 9, infoPtr, (uint)size)) {
      throw new InvalidOperationException("SetInformationJobObject failed");
    }
    Marshal.FreeHGlobal(infoPtr);

    var inherit = new SECURITY_ATTRIBUTES();
    inherit.nLength = Marshal.SizeOf(inherit);
    inherit.bInheritHandle = true;

    IntPtr stdoutRead;
    IntPtr stdoutWrite;
    IntPtr stderrRead;
    IntPtr stderrWrite;
    if (!CreatePipe(out stdoutRead, out stdoutWrite, ref inherit, 0)) {
      throw new InvalidOperationException("stdout pipe failed");
    }
    if (!CreatePipe(out stderrRead, out stderrWrite, ref inherit, 0)) {
      throw new InvalidOperationException("stderr pipe failed");
    }
    SetHandleInformation(stdoutRead, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(stderrRead, HANDLE_FLAG_INHERIT, 0);

    IntPtr stdinHandle = CreateFile("NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, ref inherit, OPEN_EXISTING, 0, IntPtr.Zero);
    if (stdinHandle == new IntPtr(-1)) {
      throw new InvalidOperationException("NUL stdin failed");
    }

    var startup = new STARTUPINFO();
    startup.cb = Marshal.SizeOf(startup);
    startup.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    startup.wShowWindow = 0;
    startup.hStdInput = stdinHandle;
    startup.hStdOutput = stdoutWrite;
    startup.hStdError = stderrWrite;

    var commandLine = new StringBuilder(Quote(command));
    if (args != null) {
      foreach (var arg in args) {
        commandLine.Append(' ');
        commandLine.Append(Quote(arg ?? ""));
      }
    }
    PROCESS_INFORMATION pi;
    uint flags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW;
    // Resolve bare names through explicit PATH entries so CreateProcess does
    // not implicitly trust an executable in the untrusted working directory.
    if (!CreateProcess(ResolveExecutable(command), commandLine, IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, string.IsNullOrEmpty(cwd) ? null : cwd, ref startup, out pi)) {
      throw new InvalidOperationException("CreateProcess failed: " + Marshal.GetLastWin32Error());
    }

    CloseHandle(stdoutWrite);
    CloseHandle(stderrWrite);
    CloseHandle(stdinHandle);

    if (!AssignProcessToJobObject(job, pi.hProcess)) {
      TerminateProcess(pi.hProcess, 1);
      throw new InvalidOperationException("AssignProcessToJobObject failed: " + Marshal.GetLastWin32Error());
    }

    Console.Error.WriteLine("pid=" + pi.dwProcessId);
    Console.Error.Flush();

    if (ResumeThread(pi.hThread) == 0xFFFFFFFF) {
      CloseHandle(job);
      throw new InvalidOperationException("ResumeThread failed");
    }
    CloseHandle(pi.hThread);

    var stdoutCopy = Task.Run(() => CopyPipe(stdoutRead, Console.OpenStandardOutput()));
    var stderrCopy = Task.Run(() => CopyPipe(stderrRead, Console.OpenStandardError()));
    var jobGate = new object();
    Action closeJob = () => {
      lock (jobGate) {
        if (job != IntPtr.Zero) {
          CloseHandle(job);
          job = IntPtr.Zero;
        }
      }
    };
    var parentWatch = Task.Run(() => {
      if (parentPid <= 0) {
        return;
      }
      IntPtr parentHandle = OpenProcess(0x00101000, false, parentPid);
      if (parentHandle == IntPtr.Zero) {
        Console.Error.WriteLine("parent-open-failed");
        closeJob();
        return;
      }
      WaitForSingleObject(parentHandle, INFINITE);
      Console.Error.WriteLine("parent-exited");
      CloseHandle(parentHandle);
      closeJob();
    });

    WaitForSingleObject(pi.hProcess, INFINITE);
    uint exitCode;
    if (!GetExitCodeProcess(pi.hProcess, out exitCode)) {
      exitCode = 1;
    }
    Console.Error.WriteLine("child-exit=" + exitCode);
    CloseHandle(pi.hProcess);
    closeJob();
    Task.WaitAll(new Task[] { stdoutCopy, stderrCopy }, 5000);
    return (int)exitCode;
  }
}
"@
$parentPid = 0
if ($spec.parentPid) { $parentPid = [int]$spec.parentPid }
try {
  $code = [RedlineOwnedSpawn]::Run([string]$spec.command, [string[]]$argList, $cwd, $parentPid)
  [Console]::Error.WriteLine("helper-exit=" + $code)
  exit $code
} catch {
  [Console]::Error.WriteLine(($_ | Out-String))
  exit 1
}
`;

export async function spawnOwnedProcess(
  command: string,
  args: readonly string[],
  options: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<OwnedProcess> {
  if (process.platform === "win32") {
    return spawnWindowsJobProcess(command, args, options);
  }
  return spawnUnixOwnedProcess(command, args, options);
}

function spawnUnixOwnedProcess(
  command: string,
  args: readonly string[],
  options: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv },
): OwnedProcess {
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    windowsHide: true,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (!child.pid || !child.stdout || !child.stderr) {
    throw new Error("The child process started without a pid or stdio pipes.");
  }
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  child.stdout.pipe(stdout);
  child.stderr.pipe(stderr);
  const exit = new Promise<number | null>((resolve) => {
    child.on("close", (code) => resolve(code));
    child.on("error", () => resolve(1));
  });
  let closed = false;
  return {
    pid: child.pid,
    stdout,
    stderr,
    exit,
    close: async () => {
      if (closed) {
        await exit;
        return;
      }
      closed = true;
      // Unix owned children are detached into their own process group.
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      await exit;
    },
  };
}

export function createBoundedHelperCloser(
  helper: HelperProcess,
  isClosed: () => boolean,
  options: HelperCloseOptions = {},
): () => Promise<void> {
  let closePromise: Promise<void> | null = null;
  return () => {
    if (!closePromise) {
      closePromise = (async () => {
        if (isClosed()) {
          return;
        }
        const terminated = await closeHelperProcess(helper, options);
        if (!terminated) {
          throw new Error(JOB_HELPER_CLEANUP_FAILURE);
        }
      })();
    }
    return closePromise;
  };
}

async function spawnWindowsJobProcess(
  command: string,
  args: readonly string[],
  options: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv },
): Promise<OwnedProcess> {
  // Pass the helper and its data over stdin. A temporary script can be visible
  // to Node but inaccessible to Windows PowerShell under redirected temp folders.
  const bootstrap = "$ErrorActionPreference='Stop'; [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false); $payload = [Console]::In.ReadToEnd() | ConvertFrom-Json; $spec = $payload.spec; & ([scriptblock]::Create([string]$payload.script))";

  const helper = spawn(
    windowsSystemExecutable("powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", bootstrap],
    {
      cwd: options.cwd,
      env: options.env ?? process.env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  helper.stdin?.on("error", () => { /* The helper may exit before reading stdin. */ });
  helper.stdin?.end(JSON.stringify({
    script: WINDOWS_JOB_SPAWN_SCRIPT,
    spec: { command, args, cwd: options.cwd ?? null, parentPid: process.pid },
  }));

  const stdout = new PassThrough();
  const stderr = new PassThrough();
  helper.stdout?.pipe(stdout);
  let helperClosed = false;
  const exit = new Promise<number | null>((resolve) => {
    helper.on("close", (code) => {
      helperClosed = true;
      stderr.end();
      resolve(code);
    });
    helper.on("error", () => resolve(1));
  });

  try {
    const pid = await readWindowsPid(helper, stderr);
    const close = createBoundedHelperCloser(helper, () => helperClosed);
    return {
      pid,
      stdout,
      stderr,
      exit,
      close,
    };
  } catch (error) {
    try {
      helper.kill();
    } catch {
      // Best-effort cleanup of a failed helper spawn.
    }
    throw new Error(error instanceof Error ? error.message : "Windows job spawn failed.");
  }
}

// Only fixed labels and bounded numeric codes may cross the helper boundary.
export function classifyWindowsSpawnFailure(detail: string): string {
  const stage = detail.match(/\b(CreateJobObject|SetInformationJobObject|CreateProcess|AssignProcessToJobObject|ResumeThread|stdout pipe|stderr pipe|NUL stdin) failed(?::\s*(\d{1,5})\b)?/i);
  if (!stage) return "Windows job spawn failed before reporting a process id.";
  return "Windows job spawn failed at " + stage[1] + (stage[2] ? " (Win32 " + stage[2] + ")" : "") + ".";
}

function readWindowsPid(helper: ChildProcess, stderr: PassThrough): Promise<number> {
  return new Promise((resolve, reject) => {
    let pending = Buffer.alloc(0);
    let settled = false;
    let stderrEnded = false;
    let closed = false;
    let closeCode: number | null = null;
    const timer = setTimeout(() => {
      fail(new Error("Windows job spawn did not report a process id."));
    }, 15_000);

    const succeed = (pid: number, rest: Buffer) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      helper.stderr?.off("data", onData);
      helper.stderr?.off("end", onEnd);
      if (rest.length > 0) {
        stderr.write(rest);
      }
      helper.stderr?.pipe(stderr);
      resolve(pid);
    };

    const fail = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(error);
    };

    const tryParse = () => {
      const newline = pending.indexOf(0x0a);
      if (newline === -1) {
        return false;
      }
      const line = pending.subarray(0, newline).toString("utf8").replace(/\r$/, "").trim();
      const rest = pending.subarray(newline + 1);
      const match = line.match(/^pid=(\d+)$/);
      if (!match) {
        fail(new Error(classifyWindowsSpawnFailure(line)));
        return true;
      }
      succeed(Number(match[1]), rest);
      return true;
    };

    const finishIfDone = () => {
      if (settled || !closed || !stderrEnded) {
        return;
      }
      if (tryParse()) {
        return;
      }
      fail(new Error(classifyWindowsSpawnFailure(pending.toString("utf8")) +
        " Helper exit code: " + (closeCode ?? "null") + "."));
    };

    const onData = (chunk: Buffer) => {
      if (pending.length + chunk.length > 65_536) {
        fail(new Error("Windows job spawn exceeded the helper diagnostic limit."));
        return;
      }
      pending = Buffer.concat([pending, chunk]);
      tryParse();
    };

    const onEnd = () => {
      stderrEnded = true;
      finishIfDone();
    };

    helper.stderr?.on("data", onData);
    helper.stderr?.on("end", onEnd);
    helper.on("error", (error) => fail(error));
    helper.on("close", (code) => {
      closed = true;
      closeCode = code;
      setTimeout(() => {
        stderrEnded = true;
        finishIfDone();
      }, 50);
    });
  });
}
