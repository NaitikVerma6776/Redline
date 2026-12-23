import { spawn, type ChildProcess } from "node:child_process";
import {
  minimalSubprocessEnvironment,
  runCommand,
  stopProcessTree,
  windowsSystemExecutable,
  type StopProcessTreeOptions,
} from "./process.js";

export interface TrackedProcess {
  readonly pid: number;
  readonly startedAt: string;
}

export interface ProcessCleanupResult {
  readonly verified: boolean;
  readonly remaining: readonly TrackedProcess[];
  readonly tracked: readonly TrackedProcess[];
  readonly reason: string | null;
}

interface ListedProcess {
  readonly pid: number;
  readonly parentPid: number;
  readonly startedAt: string;
}

const trackers = new Map<number, ProcessTreeTracker>();
let listingInFlight: Promise<ListedProcess[]> | null = null;
let listingCache: { readonly at: number; readonly value: ListedProcess[] } | null = null;

const WINDOWS_PROCESS_LIST_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public sealed class RedlineProcessRow {
  public int ProcessId { get; set; }
  public int ParentProcessId { get; set; }
  public string CreationDate { get; set; }
}

public static class RedlineProcessList {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct PROCESSENTRY32 {
    public uint dwSize;
    public uint cntUsage;
    public uint th32ProcessID;
    public UIntPtr th32DefaultHeapID;
    public uint th32ModuleID;
    public uint cntThreads;
    public uint th32ParentProcessID;
    public int pcPriClassBase;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct FILETIME { public uint Low; public uint High; }

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);
  [DllImport("kernel32.dll", EntryPoint = "Process32FirstW", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool Process32First(IntPtr snapshot, ref PROCESSENTRY32 entry);
  [DllImport("kernel32.dll", EntryPoint = "Process32NextW", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool Process32Next(IntPtr snapshot, ref PROCESSENTRY32 entry);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetProcessTimes(IntPtr process, out FILETIME creation, out FILETIME exit, out FILETIME kernel, out FILETIME user);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);

  static string CreationDate(uint processId) {
    IntPtr process = OpenProcess(0x1000, false, processId);
    if (process == IntPtr.Zero) return "";
    try {
      FILETIME creation, exit, kernel, user;
      if (!GetProcessTimes(process, out creation, out exit, out kernel, out user)) return "";
      long fileTime = ((long)creation.High << 32) | creation.Low;
      long unixMilliseconds = (fileTime - 116444736000000000L) / 10000L;
      return "/Date(" + unixMilliseconds + ")/";
    } finally {
      CloseHandle(process);
    }
  }

  public static RedlineProcessRow[] List() {
    IntPtr snapshot = CreateToolhelp32Snapshot(0x00000002, 0);
    if (snapshot == new IntPtr(-1)) throw new InvalidOperationException("CreateToolhelp32Snapshot failed: " + Marshal.GetLastWin32Error());
    try {
      var rows = new List<RedlineProcessRow>();
      var entry = new PROCESSENTRY32();
      entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
      if (!Process32First(snapshot, ref entry)) throw new InvalidOperationException("Process32First failed: " + Marshal.GetLastWin32Error());
      do {
        rows.Add(new RedlineProcessRow {
          ProcessId = checked((int)entry.th32ProcessID),
          ParentProcessId = checked((int)entry.th32ParentProcessID),
          CreationDate = CreationDate(entry.th32ProcessID)
        });
        entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
      } while (Process32Next(snapshot, ref entry));
      return rows.ToArray();
    } finally {
      CloseHandle(snapshot);
    }
  }
}
"@
[RedlineProcessList]::List() | ConvertTo-Json -Compress
`;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Only ESRCH proves absence; permission and other errors are indeterminate.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function listProcessesUncached(): Promise<ListedProcess[]> {
  if (process.platform === "win32") {
    const result = await runCommand(
      windowsSystemExecutable("powershell.exe"),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        WINDOWS_PROCESS_LIST_SCRIPT,
      ],
      { timeoutMs: 20_000, env: minimalSubprocessEnvironment() },
    );
    if (result.exitCode !== 0 || !result.stdout.trim()) {
      throw new Error("Unable to list Windows processes (exit " + result.exitCode + ").");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout) as unknown;
    } catch {
      throw new Error("Windows process listing was not valid JSON.");
    }
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return rows.flatMap((row) => {
      if (!row || typeof row !== "object") {
        return [];
      }
      const record = row as { ProcessId?: unknown; ParentProcessId?: unknown; CreationDate?: unknown };
      if (typeof record.ProcessId !== "number" || typeof record.ParentProcessId !== "number") {
        return [];
      }
      return [
        {
          pid: record.ProcessId,
          parentPid: record.ParentProcessId,
          startedAt: typeof record.CreationDate === "string" ? record.CreationDate : String(record.CreationDate ?? ""),
        },
      ];
    });
  }

  const result = await runCommand("ps", ["-eo", "pid=,ppid=,lstart="], { timeoutMs: 10_000, env: minimalSubprocessEnvironment() });
  if (result.exitCode !== 0) {
    throw new Error("Unable to list processes (exit " + result.exitCode + ").");
  }
  return parseUnixProcessList(result.stdout);
}

export function parseUnixProcessList(output: string): ListedProcess[] {
  const processes: ListedProcess[] = [];
  for (const rawLine of output.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    let index = 0;
    const readField = (): string => {
      while (index < line.length && isProcessWhitespace(line.charCodeAt(index))) {
        index += 1;
      }
      const start = index;
      while (index < line.length && !isProcessWhitespace(line.charCodeAt(index))) {
        index += 1;
      }
      return line.slice(start, index);
    };

    const pidText = readField();
    const parentPidText = readField();
    const startedAt = line.slice(index).trim();
    if (!isDecimalInteger(pidText) || !isDecimalInteger(parentPidText) || !startedAt) {
      continue;
    }

    const pid = Number(pidText);
    const parentPid = Number(parentPidText);
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(parentPid)) {
      continue;
    }
    processes.push({ pid, parentPid, startedAt });
  }
  return processes;
}

function isProcessWhitespace(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d);
}

function isDecimalInteger(value: string): boolean {
  if (!value) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x30 || code > 0x39) {
      return false;
    }
  }
  return true;
}

async function listProcesses(): Promise<ListedProcess[]> {
  if (listingCache && Date.now() - listingCache.at < 250) {
    return listingCache.value;
  }
  if (!listingInFlight) {
    listingInFlight = listProcessesUncached()
      .then((value) => {
        listingCache = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        listingInFlight = null;
      });
  }
  return listingInFlight;
}

function descendantsOf(rootPid: number, processes: readonly ListedProcess[]): ListedProcess[] {
  const byParent = new Map<number, ListedProcess[]>();
  for (const item of processes) {
    const siblings = byParent.get(item.parentPid) ?? [];
    siblings.push(item);
    byParent.set(item.parentPid, siblings);
  }
  const found: ListedProcess[] = [];
  const queue = [rootPid];
  const seen = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }
    for (const child of byParent.get(current) ?? []) {
      if (seen.has(child.pid)) {
        continue;
      }
      seen.add(child.pid);
      found.push(child);
      queue.push(child.pid);
    }
  }
  return found;
}

function sameProcess(left: TrackedProcess, right: ListedProcess): boolean {
  return left.pid === right.pid && left.startedAt === right.startedAt;
}

export interface HelperProcess {
  readonly stdin: ChildProcess["stdin"];
  kill(): boolean;
  once(event: "close", listener: () => void): unknown;
}

export interface HelperCloseOptions {
  readonly gracefulTimeoutMs?: number;
  readonly terminationTimeoutMs?: number;
}

export const JOB_HELPER_CLEANUP_FAILURE = "Windows Job Object helper process did not exit after cleanup was requested.";
export const DEFAULT_CLEANUP_DEADLINE_MS = 15_000;
const CLEANUP_DEADLINE_EXCEEDED = "Process cleanup deadline expired before termination could be verified.";

function remainingMs(deadlineMs: number): number {
  return Math.max(0, deadlineMs - Date.now());
}

function awaitWithDeadline<T>(promise: Promise<T>, deadlineMs: number, label: string): Promise<T> {
  const timeoutMs = remainingMs(deadlineMs);
  if (timeoutMs === 0) {
    promise.catch(() => undefined);
    return Promise.reject(new Error(`${CLEANUP_DEADLINE_EXCEEDED} (${label})`));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      promise.catch(() => undefined);
      reject(new Error(`${CLEANUP_DEADLINE_EXCEEDED} (${label})`));
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function closeHelperProcess(
  helper: HelperProcess,
  options: HelperCloseOptions = {},
): Promise<boolean> {
  const gracefulTimeoutMs = options.gracefulTimeoutMs ?? 5_000;
  const terminationTimeoutMs = options.terminationTimeoutMs ?? 5_000;
  return new Promise((resolve) => {
    let settled = false;
    let gracefulTimer: NodeJS.Timeout;
    let terminationTimer: NodeJS.Timeout | undefined;
    const finish = (terminated: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(gracefulTimer);
      if (terminationTimer) {
        clearTimeout(terminationTimer);
      }
      resolve(terminated);
    };
    const forceKillAndWait = () => {
      clearTimeout(gracefulTimer);
      if (settled || terminationTimer) {
        return;
      }
      try {
        helper.kill();
      } catch {
        finish(false);
        return;
      }
      if (settled) {
        return;
      }
      terminationTimer = setTimeout(() => finish(false), terminationTimeoutMs);
    };

    helper.once("close", () => finish(true));
    gracefulTimer = setTimeout(forceKillAndWait, gracefulTimeoutMs);
    try {
      helper.stdin?.end();
    } catch {
      forceKillAndWait();
    }
  });
}

interface WindowsJobHandle {
  close(options?: HelperCloseOptions): Promise<boolean>;
}

export function windowsCreationTimeMs(startedAt: string | null): number | null {
  const match = startedAt?.match(/^\/Date\((\d+)(?:[+-]\d{4})?\)\/$/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

async function attachWindowsJob(pid: number, startedAt: string | null): Promise<WindowsJobHandle | null> {
  if (process.platform !== "win32") {
    return null;
  }
  const creationTimeMs = windowsCreationTimeMs(startedAt);
  if (creationTimeMs === null || !Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error("Unable to verify Windows job process identity.");
  }
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class RedlineJob {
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
  public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetProcessTimes(IntPtr handle, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateProcess(IntPtr handle, uint exitCode);
  public static long CreationTimeMs(IntPtr handle) {
    long creation, exit, kernel, user;
    if (!GetProcessTimes(handle, out creation, out exit, out kernel, out user)) return -1;
    return (creation - 116444736000000000L) / 10000L;
  }
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr handle);
}
"@
$job = [RedlineJob]::CreateJobObject([IntPtr]::Zero, $null)
if ($job -eq [IntPtr]::Zero) { throw 'CreateJobObject failed' }
$info = New-Object RedlineJob+JOBOBJECT_EXTENDED_LIMIT_INFORMATION
$info.BasicLimitInformation.LimitFlags = 0x2000
$size = [Runtime.InteropServices.Marshal]::SizeOf($info)
$ptr = [Runtime.InteropServices.Marshal]::AllocHGlobal($size)
[Runtime.InteropServices.Marshal]::StructureToPtr($info, $ptr, $false)
if (-not [RedlineJob]::SetInformationJobObject($job, 9, $ptr, [uint32]$size)) { throw 'SetInformationJobObject failed' }
$handle = [RedlineJob]::OpenProcess(0x1101, $false, ${pid})
if ($handle -eq [IntPtr]::Zero) { throw 'OpenProcess failed' }
if ([RedlineJob]::CreationTimeMs($handle) -ne [long]${creationTimeMs}) {
  [void][RedlineJob]::CloseHandle($handle)
  [void][RedlineJob]::CloseHandle($job)
  throw 'Process identity changed before Job Object assignment'
}
if (-not [RedlineJob]::AssignProcessToJobObject($job, $handle)) { throw 'AssignProcessToJobObject failed' }
[Console]::Out.WriteLine('job-ready')
[Console]::Out.Flush()
[void][Console]::In.ReadToEnd()
if ([RedlineJob]::WaitForSingleObject($handle, 0) -ne 0 -and -not [RedlineJob]::TerminateProcess($handle, 1)) {
  if ([RedlineJob]::WaitForSingleObject($handle, 0) -ne 0) { throw 'TerminateProcess failed after identity verification' }
}
[void][RedlineJob]::WaitForSingleObject($handle, 5000)
[void][RedlineJob]::CloseHandle($handle)
[void][RedlineJob]::CloseHandle($job)
`;
  const helper = spawn(
    windowsSystemExecutable("powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let helperClosed = false;
  const ready = await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    const timer = setTimeout(() => finish(false), 8_000);
    helper.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString("utf8").includes("job-ready")) {
        clearTimeout(timer);
        finish(true);
      }
    });
    helper.on("error", () => {
      clearTimeout(timer);
      finish(false);
    });
    helper.on("close", () => {
      helperClosed = true;
      clearTimeout(timer);
      finish(false);
    });
  });
  const closeHelper = (options: HelperCloseOptions = {}): Promise<boolean> =>
    helperClosed ? Promise.resolve(true) : closeHelperProcess(helper, options);
  if (!ready) {
    const closed = await closeHelper({ gracefulTimeoutMs: 0 });
    throw new Error(closed
      ? "Windows Job Object assignment or process identity verification failed."
      : JOB_HELPER_CLEANUP_FAILURE);
  }
  return { close: (options) => closeHelper(options) };
}

export async function stopVerifiedWindowsProcessTree(
  pid: number,
  expectedStartedAt: string,
  timeoutMs: number,
): Promise<void> {
  if (process.platform !== "win32") {
    throw new Error("Verified Windows process cleanup is only available on Windows.");
  }
  if (!Number.isSafeInteger(pid) || pid <= 0 || windowsCreationTimeMs(expectedStartedAt) === null) {
    throw new Error(`Unable to verify Windows process identity for ${pid}.`);
  }
  const job = await attachWindowsJob(pid, expectedStartedAt);
  if (!job) {
    throw new Error(`Unable to attach a cleanup Job Object to verified process ${pid}.`);
  }
  const closed = await job.close({
    gracefulTimeoutMs: 0,
    terminationTimeoutMs: Math.max(0, timeoutMs),
  });
  if (!closed) {
    throw new Error(`Windows Job Object cleanup could not be verified for process ${pid}.`);
  }
}

export interface ProcessTreeTrackerOptions {
  readonly listProcessesImpl?: () => Promise<ListedProcess[]>;
  readonly listProcessesFreshImpl?: () => Promise<ListedProcess[]>;
  readonly stopProcessImpl?: (pid: number, options?: StopProcessTreeOptions) => Promise<void>;
  readonly stopProcessGroupImpl?: (pid: number) => void;
  readonly attachJobImpl?: (pid: number, startedAt: string | null) => Promise<WindowsJobHandle | null>;
  readonly isAliveImpl?: (pid: number) => boolean;
}

export interface StopAndVerifyOptions {
  readonly deadlineMs?: number;
}

export class ProcessTreeTracker {
  readonly rootPid: number;
  private readonly tracked = new Map<string, TrackedProcess>();
  private readonly listProcessesImpl: () => Promise<ListedProcess[]>;
  private readonly listProcessesFreshImpl: () => Promise<ListedProcess[]>;
  private readonly stopProcessImpl: (pid: number, options?: StopProcessTreeOptions) => Promise<void>;
  private readonly stopProcessGroupImpl: (pid: number) => void;
  private readonly attachJobImpl: (pid: number, startedAt: string | null) => Promise<WindowsJobHandle | null>;
  private readonly isAliveImpl: (pid: number) => boolean;
  private rootIdentityInitialized = false;
  private rootIdentity: TrackedProcess | null = null;
  private rootIdentityError: string | null = null;
  private ownsProcessGroup = false;
  private timer: NodeJS.Timeout | null = null;
  private job: WindowsJobHandle | null = null;
  private jobCleanupError: string | null = null;
  private jobAttach: Promise<void> = Promise.resolve();
  private snapshotError: string | null = null;
  private snapshotInFlight: Promise<void> | null = null;
  private stopped = false;

  constructor(rootPid: number, options: ProcessTreeTrackerOptions = {}) {
    this.rootPid = rootPid;
    this.listProcessesImpl = options.listProcessesImpl ?? listProcesses;
    this.listProcessesFreshImpl =
      options.listProcessesFreshImpl ?? options.listProcessesImpl ?? listProcessesUncached;
    this.stopProcessImpl = options.stopProcessImpl ?? stopProcessTree;
    this.stopProcessGroupImpl =
      options.stopProcessGroupImpl ?? ((pid) => process.kill(-pid, "SIGKILL"));
    this.attachJobImpl = options.attachJobImpl ?? attachWindowsJob;
    this.isAliveImpl = options.isAliveImpl ?? processIsAlive;
  }

  trackedProcesses(): TrackedProcess[] {
    return [...this.tracked.values()];
  }

  async start(): Promise<void> {
    await this.snapshot();
    this.timer = setInterval(() => {
      if (this.stopped) {
        return;
      }
      void this.snapshot().catch((error: unknown) => {
        this.snapshotError = error instanceof Error ? error.message : String(error);
      });
    }, 750);
    this.timer.unref?.();
    this.jobAttach = this.attachJobImpl(this.rootPid, this.rootIdentity?.startedAt ?? null)
      .then(async (job) => {
        if (this.stopped) {
          if (job && !(await job.close())) {
            this.jobCleanupError = JOB_HELPER_CLEANUP_FAILURE;
          }
          return;
        }
        this.job = job;
      })
      .catch((error: unknown) => {
        this.jobCleanupError = error instanceof Error ? error.message : String(error);
      });
  }

  async snapshot(): Promise<void> {
    if (this.snapshotInFlight) {
      return this.snapshotInFlight;
    }
    this.snapshotInFlight = this.captureSnapshot().finally(() => {
      this.snapshotInFlight = null;
    });
    return this.snapshotInFlight;
  }

  async stopAndVerify(
    extra: readonly TrackedProcess[] = [],
    options: StopAndVerifyOptions = {},
  ): Promise<ProcessCleanupResult> {
    const deadlineMs = Date.now() + Math.max(0, options.deadlineMs ?? DEFAULT_CLEANUP_DEADLINE_MS);
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const item of extra) {
      this.remember(item);
    }
    if (!this.rootIdentityInitialized) {
      this.rootIdentityInitialized = true;
      const persistedRoot = extra.find((item) => item.pid === this.rootPid && hasVerifiedIdentity(item));
      if (persistedRoot) {
        this.rootIdentity = persistedRoot;
      } else {
        this.rootIdentityError = `Unable to verify identity for process ${this.rootPid}.`;
      }
    }
    let cleanupSnapshotError: string | null = null;
    const stopErrors = new Set<string>();
    const recordSnapshotError = (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      cleanupSnapshotError = cleanupSnapshotError ?? message;
      this.snapshotError = message;
    };

    try {
      await awaitWithDeadline(this.snapshot(), deadlineMs, "final process snapshot");
    } catch (error) {
      recordSnapshotError(error);
    }
    try {
      await awaitWithDeadline(this.jobAttach, deadlineMs, "Windows Job Object attach");
    } catch (error) {
      this.jobCleanupError =
        this.jobCleanupError ?? (error instanceof Error ? error.message : String(error));
    }
    if (this.job) {
      const job = this.job;
      this.job = null;
      const leftMs = remainingMs(deadlineMs);
      const gracefulTimeoutMs = Math.min(5_000, Math.floor(leftMs / 2));
      const terminationTimeoutMs = Math.min(5_000, Math.max(0, leftMs - gracefulTimeoutMs));
      try {
        const closed = await awaitWithDeadline(
          job.close({ gracefulTimeoutMs, terminationTimeoutMs }),
          deadlineMs,
          "Windows Job Object helper close",
        );
        if (!closed) {
          this.jobCleanupError = this.jobCleanupError ?? JOB_HELPER_CLEANUP_FAILURE;
        }
      } catch (error) {
        this.jobCleanupError =
          this.jobCleanupError ?? (error instanceof Error ? error.message : String(error));
      }
    }
    if (process.platform !== "win32" && this.ownsProcessGroup && this.rootIdentity) {
      if (await this.stillMatches(this.rootIdentity, deadlineMs, recordSnapshotError)) {
        try {
          this.stopProcessGroupImpl(this.rootPid);
        } catch {
          // The process group may already be gone.
        }
      }
    }
    const targets = this.trackedProcesses();
    for (const item of targets) {
      if (remainingMs(deadlineMs) === 0) {
        stopErrors.add(`${CLEANUP_DEADLINE_EXCEEDED} (stop targets)`);
        break;
      }
      if (await this.stillMatches(item, deadlineMs, recordSnapshotError)) {
        try {
          await awaitWithDeadline(
            this.stopProcessImpl(item.pid, {
              timeoutMs: remainingMs(deadlineMs),
              expectedStartedAt: item.startedAt,
            }),
            deadlineMs,
            `stop process ${item.pid}`,
          );
        } catch (error) {
          stopErrors.add(error instanceof Error ? error.message : String(error));
        }
      }
    }
    while (true) {
      const remaining = await this.remainingMatches(deadlineMs, recordSnapshotError);
      if (remaining.length === 0) {
        trackers.delete(this.rootPid);
        const reason = cleanupReason(
          cleanupSnapshotError ?? this.snapshotError,
          this.jobCleanupError,
          false,
          [...stopErrors],
        );
        return {
          verified: reason === null,
          remaining: [],
          tracked: targets,
          reason,
        };
      }
      if (remainingMs(deadlineMs) === 0) {
        trackers.delete(this.rootPid);
        return {
          verified: false,
          remaining,
          tracked: targets,
          reason:
            cleanupReason(
              cleanupSnapshotError ?? this.snapshotError,
              this.jobCleanupError,
              true,
              [...stopErrors],
            ) ?? "Process cleanup could not be verified.",
        };
      }
      for (const item of remaining) {
        if (remainingMs(deadlineMs) === 0) {
          stopErrors.add(`${CLEANUP_DEADLINE_EXCEEDED} (retry stop)`);
          break;
        }
        if (!(await this.stillMatches(item, deadlineMs, recordSnapshotError))) {
          continue;
        }
        try {
          await awaitWithDeadline(
            this.stopProcessImpl(item.pid, {
              timeoutMs: remainingMs(deadlineMs),
              expectedStartedAt: item.startedAt,
            }),
            deadlineMs,
            `stop process ${item.pid}`,
          );
        } catch (error) {
          stopErrors.add(error instanceof Error ? error.message : String(error));
        }
      }
      const waitMs = Math.min(100, remainingMs(deadlineMs));
      if (waitMs > 0) {
        await sleep(waitMs);
      }
    }
  }

  private async captureSnapshot(): Promise<void> {
    const processes = await this.listProcessesImpl();
    const root = processes.find((item) => item.pid === this.rootPid);
    if (!this.rootIdentityInitialized) {
      this.rootIdentityInitialized = true;
      if (root && hasVerifiedIdentity(root)) {
        this.rootIdentity = { pid: root.pid, startedAt: root.startedAt };
        this.ownsProcessGroup = true;
        this.remember(this.rootIdentity);
      } else {
        this.rootIdentityError = `Unable to verify identity for process ${this.rootPid}.`;
      }
    } else if (root && this.rootIdentity && sameProcess(this.rootIdentity, root)) {
      this.remember(this.rootIdentity);
    }
    let identityError = this.rootIdentityError;
    for (const parent of this.tracked.values()) {
      if (!hasVerifiedIdentity(parent)) {
        identityError = identityError ?? `Unable to verify identity for process ${parent.pid}.`;
        continue;
      }
      const currentParent = processes.find((item) => item.pid === parent.pid);
      if (!currentParent || !sameProcess(parent, currentParent)) {
        continue;
      }
      for (const child of descendantsOf(parent.pid, processes)) {
        if (!hasVerifiedIdentity(child)) {
          identityError = identityError ?? `Unable to verify identity for process ${child.pid}.`;
          continue;
        }
        this.remember({ pid: child.pid, startedAt: child.startedAt });
      }
    }
    this.snapshotError = identityError;
  }

  private remember(item: TrackedProcess): void {
    this.tracked.set(`${item.pid}:${item.startedAt}`, item);
  }

  private async stillMatches(
    item: TrackedProcess,
    deadlineMs: number,
    onError: (error: unknown) => void,
  ): Promise<boolean> {
    if (!hasVerifiedIdentity(item)) {
      onError(new Error(`Unable to verify identity for process ${item.pid}.`));
      return false;
    }
    if (!this.isAliveImpl(item.pid)) {
      return false;
    }
    try {
      const listed = (
        await awaitWithDeadline(this.listProcessesFreshImpl(), deadlineMs, `inspect process ${item.pid}`)
      ).find((entry) => entry.pid === item.pid);
      if (!listed) {
        if (this.isAliveImpl(item.pid)) {
          onError(new Error(`Unable to verify identity for live process ${item.pid}.`));
        }
        return false;
      }
      if (!hasVerifiedIdentity(listed)) {
        onError(new Error(`Unable to verify identity for process ${item.pid}.`));
        return false;
      }
      return sameProcess(item, listed);
    } catch (error) {
      onError(error);
      return false;
    }
  }

  private async remainingMatches(
    deadlineMs: number,
    onError: (error: unknown) => void,
  ): Promise<TrackedProcess[]> {
    const alive = this.trackedProcesses().filter((item) => this.isAliveImpl(item.pid));
    if (alive.length === 0) {
      return [];
    }
    let listed: ListedProcess[] = [];
    try {
      listed = await awaitWithDeadline(this.listProcessesFreshImpl(), deadlineMs, "remaining process check");
    } catch (error) {
      onError(error);
      return alive;
    }
    const remaining: TrackedProcess[] = [];
    for (const item of alive) {
      if (!hasVerifiedIdentity(item)) {
        onError(new Error(`Unable to verify identity for process ${item.pid}.`));
        remaining.push(item);
        continue;
      }
      const current = listed.find((entry) => entry.pid === item.pid);
      if (!current) {
        onError(new Error(`Unable to verify identity for live process ${item.pid}.`));
        remaining.push(item);
        continue;
      }
      if (!hasVerifiedIdentity(current)) {
        onError(new Error(`Unable to verify identity for process ${item.pid}.`));
        remaining.push(item);
        continue;
      }
      if (sameProcess(item, current)) {
        remaining.push(item);
      }
    }
    return remaining;
  }
}

function hasVerifiedIdentity(item: { readonly startedAt: string }): boolean {
  return item.startedAt.length > 0 && !item.startedAt.startsWith("alive-");
}

function cleanupReason(
  snapshotError: string | null,
  jobCleanupError: string | null,
  descendantsRemain = false,
  stopErrors: readonly string[] = [],
): string | null {
  const reasons = [
    descendantsRemain ? "Tirion descendant processes were still running after cleanup." : null,
    snapshotError,
    jobCleanupError,
    ...stopErrors,
  ].filter((reason): reason is string => reason !== null && reason.length > 0);
  return reasons.length > 0 ? reasons.join(" ") : null;
}

export async function beginProcessTracking(rootPid: number): Promise<ProcessTreeTracker> {
  const existing = trackers.get(rootPid);
  if (existing) {
    return existing;
  }
  const tracker = new ProcessTreeTracker(rootPid);
  trackers.set(rootPid, tracker);
  try {
    await tracker.start();
  } catch (error) {
    trackers.delete(rootPid);
    throw error;
  }
  return tracker;
}

export function getProcessTracker(rootPid: number): ProcessTreeTracker | undefined {
  return trackers.get(rootPid);
}

export async function cleanupOwnedProcesses(options: {
  readonly rootPid?: number | null;
  readonly persisted?: readonly TrackedProcess[];
  readonly deadlineMs?: number;
}): Promise<ProcessCleanupResult> {
  const persisted = options.persisted ?? [];
  const rootPid = options.rootPid ?? null;
  const deadlineMs = Date.now() + Math.max(0, options.deadlineMs ?? DEFAULT_CLEANUP_DEADLINE_MS);
  if (rootPid) {
    let tracker = trackers.get(rootPid);
    if (!tracker && processIsAlive(rootPid)) {
      try {
        tracker = await awaitWithDeadline(
          beginProcessTracking(rootPid),
          deadlineMs,
          "begin process tracking",
        );
        const settleMs = Math.min(800, remainingMs(deadlineMs));
        if (settleMs > 0) {
          await sleep(settleMs);
        }
        await awaitWithDeadline(tracker.snapshot(), deadlineMs, "process tracking snapshot");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const existingTracker = tracker ?? trackers.get(rootPid);
        if (existingTracker) {
          return existingTracker.stopAndVerify(persisted, { deadlineMs: remainingMs(deadlineMs) });
        }
        return {
          verified: false,
          remaining: persisted.filter((item) => processIsAlive(item.pid)),
          tracked: persisted,
          reason: message,
        };
      }
    }
    if (tracker) {
      return tracker.stopAndVerify(persisted, { deadlineMs: remainingMs(deadlineMs) });
    }
    if (persisted.length === 0) {
      return {
        verified: false,
        remaining: [],
        tracked: [],
        reason: "The Tirion parent process exited before its descendants could be tracked.",
      };
    }
  }

  for (const item of persisted) {
    const tracker = trackers.get(item.pid);
    if (tracker) {
      return tracker.stopAndVerify(persisted, { deadlineMs: remainingMs(deadlineMs) });
    }
  }

  if (persisted.length === 0) {
    return { verified: true, remaining: [], tracked: [], reason: null };
  }

  const ephemeral = new ProcessTreeTracker(persisted[0]?.pid ?? 0);
  return ephemeral.stopAndVerify(persisted, { deadlineMs: remainingMs(deadlineMs) });
}

export async function spawnTracked(
  command: string,
  args: readonly string[],
  options: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv },
): Promise<{ child: ChildProcess; tracker: ProcessTreeTracker }> {
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  if (!child.pid) {
    throw new Error("The child process started without a pid.");
  }
  const tracker = await beginProcessTracking(child.pid);
  return { child, tracker };
}
