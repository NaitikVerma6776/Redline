import { spawn, type ChildProcess } from "node:child_process";
import { runCommand, stopProcessTree, windowsSystemExecutable } from "./process.js";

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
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
        "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate | ConvertTo-Json -Compress",
      ],
      { timeoutMs: 20_000 },
    );
    if (result.exitCode !== 0 || !result.stdout.trim()) {
      throw new Error(result.stderr.trim() || "Unable to list Windows processes.");
    }
    const parsed = JSON.parse(result.stdout) as unknown;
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

  const result = await runCommand("ps", ["-eo", "pid=,ppid=,lstart="], { timeoutMs: 10_000 });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || "Unable to list processes.");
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

interface HelperProcess {
  readonly stdin: ChildProcess["stdin"];
  kill(): boolean;
  once(event: "close", listener: () => void): unknown;
}

const JOB_HELPER_CLEANUP_FAILURE = "Windows Job Object helper process did not exit after cleanup was requested.";

export function closeHelperProcess(
  helper: HelperProcess,
  options: { readonly gracefulTimeoutMs?: number; readonly terminationTimeoutMs?: number } = {},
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

    helper.once("close", () => finish(true));
    gracefulTimer = setTimeout(() => {
      try {
        helper.kill();
      } catch {
        finish(false);
        return;
      }
      terminationTimer = setTimeout(() => finish(false), terminationTimeoutMs);
    }, gracefulTimeoutMs);
    try {
      helper.stdin?.end();
    } catch {
      finish(false);
    }
  });
}

async function attachWindowsJob(pid: number): Promise<{ close: () => Promise<boolean> } | null> {
  if (process.platform !== "win32") {
    return null;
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
$handle = [RedlineJob]::OpenProcess(0x1F0FFF, $false, ${pid})
if ($handle -eq [IntPtr]::Zero) { throw 'OpenProcess failed' }
if (-not [RedlineJob]::AssignProcessToJobObject($job, $handle)) { throw 'AssignProcessToJobObject failed' }
[Console]::Out.WriteLine('job-ready')
[Console]::Out.Flush()
[void][Console]::In.ReadToEnd()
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
  const closeHelper = (
    options: { readonly gracefulTimeoutMs?: number; readonly terminationTimeoutMs?: number } = {},
  ): Promise<boolean> =>
    helperClosed ? Promise.resolve(true) : closeHelperProcess(helper, options);
  if (!ready) {
    if (await closeHelper({ gracefulTimeoutMs: 0 })) {
      return null;
    }
    return { close: () => closeHelper({ gracefulTimeoutMs: 0 }) };
  }
  return { close: () => closeHelper() };
}

export class ProcessTreeTracker {
  readonly rootPid: number;
  private readonly tracked = new Map<string, TrackedProcess>();
  private timer: NodeJS.Timeout | null = null;
  private job: { close: () => Promise<boolean> } | null = null;
  private jobCleanupError: string | null = null;
  private jobAttach: Promise<void> = Promise.resolve();
  private snapshotError: string | null = null;
  private snapshotInFlight: Promise<void> | null = null;
  private stopped = false;

  constructor(rootPid: number) {
    this.rootPid = rootPid;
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
    this.jobAttach = attachWindowsJob(this.rootPid)
      .then(async (job) => {
        if (this.stopped) {
          if (job && !(await job.close())) {
            this.jobCleanupError = JOB_HELPER_CLEANUP_FAILURE;
          }
          return;
        }
        this.job = job;
      })
      .catch(() => undefined);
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

  async stopAndVerify(extra: readonly TrackedProcess[] = []): Promise<ProcessCleanupResult> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    try {
      await this.snapshot();
    } catch (error) {
      this.snapshotError = error instanceof Error ? error.message : String(error);
    }
    for (const item of extra) {
      this.remember(item);
    }
    await this.jobAttach.catch(() => undefined);
    if (this.job) {
      if (!(await this.job.close())) {
        this.jobCleanupError = JOB_HELPER_CLEANUP_FAILURE;
      }
      this.job = null;
    }
    const targets = this.trackedProcesses();
    for (const item of targets) {
      if (await this.stillMatches(item)) {
        await stopProcessTree(item.pid);
      }
    }
    if (process.platform !== "win32" && processIsAlive(this.rootPid)) {
      try {
        process.kill(-this.rootPid, "SIGKILL");
      } catch {
        // The process group may already be gone.
      }
    }
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const remaining = await this.remainingMatches();
      if (remaining.length === 0) {
        trackers.delete(this.rootPid);
        const reason = cleanupReason(this.snapshotError, this.jobCleanupError);
        return {
          verified: reason === null,
          remaining: [],
          tracked: targets,
          reason,
        };
      }
      for (const item of remaining) {
        await stopProcessTree(item.pid);
      }
      await sleep(100);
    }
    const remaining = await this.remainingMatches();
    trackers.delete(this.rootPid);
    return {
      verified: false,
      remaining,
      tracked: targets,
      reason:
        cleanupReason(this.snapshotError, this.jobCleanupError, remaining.length > 0) ??
        "Process cleanup could not be verified.",
    };
  }

  private async captureSnapshot(): Promise<void> {
    const processes = await listProcesses();
    const root = processes.find((item) => item.pid === this.rootPid);
    if (root) {
      this.remember({ pid: root.pid, startedAt: root.startedAt });
    } else if (processIsAlive(this.rootPid) && !this.hasPid(this.rootPid)) {
      this.remember({ pid: this.rootPid, startedAt: `alive-${this.rootPid}` });
    }
    const parents = new Set<number>([this.rootPid, ...[...this.tracked.values()].map((item) => item.pid)]);
    for (const parent of parents) {
      for (const child of descendantsOf(parent, processes)) {
        this.remember({ pid: child.pid, startedAt: child.startedAt });
      }
    }
    this.snapshotError = null;
  }

  private remember(item: TrackedProcess): void {
    this.tracked.set(`${item.pid}:${item.startedAt}`, item);
  }

  private hasPid(pid: number): boolean {
    return [...this.tracked.values()].some((item) => item.pid === pid);
  }

  private async stillMatches(item: TrackedProcess): Promise<boolean> {
    if (!processIsAlive(item.pid)) {
      return false;
    }
    try {
      const listed = (await listProcesses()).find((entry) => entry.pid === item.pid);
      return listed ? sameProcess(item, listed) || item.startedAt.startsWith("alive-") : processIsAlive(item.pid);
    } catch {
      return processIsAlive(item.pid);
    }
  }

  private async remainingMatches(): Promise<TrackedProcess[]> {
    const alive = this.trackedProcesses().filter((item) => processIsAlive(item.pid));
    if (alive.length === 0) {
      return [];
    }
    let listed: ListedProcess[] = [];
    try {
      listed = await listProcesses();
    } catch (error) {
      this.snapshotError = error instanceof Error ? error.message : String(error);
      return alive;
    }
    return alive.filter((item) => {
      const current = listed.find((entry) => entry.pid === item.pid);
      if (!current) {
        return processIsAlive(item.pid);
      }
      return sameProcess(item, current) || item.startedAt.startsWith("alive-");
    });
  }
}

function cleanupReason(
  snapshotError: string | null,
  jobCleanupError: string | null,
  descendantsRemain = false,
): string | null {
  const reasons = [
    descendantsRemain ? "Tirion descendant processes were still running after cleanup." : null,
    snapshotError,
    jobCleanupError,
  ].filter((reason): reason is string => reason !== null);
  return reasons.length > 0 ? reasons.join(" ") : null;
}

export async function beginProcessTracking(rootPid: number): Promise<ProcessTreeTracker> {
  const existing = trackers.get(rootPid);
  if (existing) {
    return existing;
  }
  const tracker = new ProcessTreeTracker(rootPid);
  trackers.set(rootPid, tracker);
  await tracker.start();
  return tracker;
}

export function getProcessTracker(rootPid: number): ProcessTreeTracker | undefined {
  return trackers.get(rootPid);
}

export async function cleanupOwnedProcesses(options: {
  readonly rootPid?: number | null;
  readonly persisted?: readonly TrackedProcess[];
}): Promise<ProcessCleanupResult> {
  const persisted = options.persisted ?? [];
  const rootPid = options.rootPid ?? null;
  if (rootPid) {
    let tracker = trackers.get(rootPid);
    if (!tracker && processIsAlive(rootPid)) {
      tracker = await beginProcessTracking(rootPid);
      await sleep(800);
      await tracker.snapshot();
    }
    if (tracker) {
      return tracker.stopAndVerify(persisted);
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
      return tracker.stopAndVerify(persisted);
    }
  }

  if (persisted.length === 0) {
    return { verified: true, remaining: [], tracked: [], reason: null };
  }

  const ephemeral = new ProcessTreeTracker(persisted[0]?.pid ?? 0);
  return ephemeral.stopAndVerify(persisted);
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
