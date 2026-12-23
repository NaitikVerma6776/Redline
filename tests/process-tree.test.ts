import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { createBoundedHelperCloser } from "../src/adapters/owned-process.js";
import { CommandTimeoutCleanupError, stopProcessTree } from "../src/adapters/process.js";
import {
  JOB_HELPER_CLEANUP_FAILURE,
  ProcessTreeTracker,
  closeHelperProcess,
  processIsAlive,
  windowsCreationTimeMs,
} from "../src/adapters/process-tree.js";

test("Windows job identity accepts only a serialized creation timestamp", () => {
  assert.equal(windowsCreationTimeMs("/Date(1797958872457)/"), 1797958872457);
  assert.equal(windowsCreationTimeMs("/Date(1797958872457+0530)/"), 1797958872457);
  for (const value of [null, "", "alive-123", "123", "/Date(999999999999999999999)/"]) {
    assert.equal(windowsCreationTimeMs(value), null);
  }
});

test("helper cleanup resolves after a normal close", async () => {
  const helper = spawn(
    process.execPath,
    ["-e", "process.stdin.resume(); process.stdin.on('end', () => process.exit(0));"],
    { stdio: ["pipe", "ignore", "ignore"] },
  );

  assert.equal(await closeHelperProcess(helper), true);
});

test("helper cleanup kills after timeout and waits for close", async () => {
  const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
    stdio: ["pipe", "ignore", "ignore"],
  });
  let closed = false;
  helper.once("close", () => {
    closed = true;
  });

  const terminated = await closeHelperProcess(helper, { gracefulTimeoutMs: 20, terminationTimeoutMs: 1_000 });

  assert.equal(terminated, true);
  assert.equal(helper.killed, true);
  assert.equal(closed, true);
});

test("helper cleanup reports failure when termination cannot be verified", async () => {
  class UnresponsiveHelper extends EventEmitter {
    readonly stdin = new PassThrough();

    kill(): boolean {
      return true;
    }
  }

  const helper = new UnresponsiveHelper();
  const cleanup = closeHelperProcess(helper, { gracefulTimeoutMs: 5, terminationTimeoutMs: 5 });

  assert.equal(await cleanup, false);
});

test("stopProcessTree refuses Windows PID-only cleanup", async () => {
  if (process.platform !== "win32") {
    return;
  }
  await assert.rejects(
    () => stopProcessTree(12345),
    /without a verified creation identity/,
  );
});

test("timeout cleanup failures retain timeout classification and cleanup details", () => {
  const error = new CommandTimeoutCleanupError(5_000, new Error("verified process cleanup failed"));
  assert.equal(error.timedOut, true);
  assert.match(error.message, /timed out after 5000ms/);
  assert.match(error.message, /verified process cleanup failed/);
});

test("owned-process closer resolves immediately on normal exit", async () => {
  class FakeHelper extends EventEmitter {
    readonly stdin = new PassThrough();
    killCalls = 0;

    kill(): boolean {
      this.killCalls += 1;
      return true;
    }
  }

  const alreadyClosed = new FakeHelper();
  const closeAlreadyClosed = createBoundedHelperCloser(alreadyClosed, () => true, {
    gracefulTimeoutMs: 5_000,
    terminationTimeoutMs: 5_000,
  });
  await closeAlreadyClosed();
  assert.equal(alreadyClosed.killCalls, 0);

  const graceful = new FakeHelper();
  graceful.stdin.on("finish", () => {
    setImmediate(() => graceful.emit("close"));
  });
  const closeGraceful = createBoundedHelperCloser(graceful, () => false, {
    gracefulTimeoutMs: 5_000,
    terminationTimeoutMs: 5_000,
  });
  await closeGraceful();
  assert.equal(graceful.killCalls, 0);
});

test("owned-process closer rejects within bounds when helper never exits", async () => {
  class UnresponsiveHelper extends EventEmitter {
    readonly stdin = new PassThrough();
    killCalls = 0;

    kill(): boolean {
      this.killCalls += 1;
      return true;
    }
  }

  const helper = new UnresponsiveHelper();
  const close = createBoundedHelperCloser(helper, () => false, {
    gracefulTimeoutMs: 25,
    terminationTimeoutMs: 25,
  });
  const started = Date.now();
  await assert.rejects(() => close(), new RegExp(JOB_HELPER_CLEANUP_FAILURE));
  await assert.rejects(() => close(), new RegExp(JOB_HELPER_CLEANUP_FAILURE));
  const elapsedMs = Date.now() - started;
  assert.equal(helper.killCalls, 1);
  assert.ok(elapsedMs < 1_000, `Expected bounded close timeout, got ${elapsedMs}ms`);
});

test("process-tree cleanup verifies normal exit cleanly", async () => {
  let alive = true;
  const tracker = new ProcessTreeTracker(100, {
    listProcessesImpl: async () => [{ pid: 100, parentPid: 1, startedAt: "t0" }],
    stopProcessImpl: async () => undefined,
    stopProcessGroupImpl: () => undefined,
    attachJobImpl: async () => null,
    isAliveImpl: () => alive,
  });
  await tracker.start();
  alive = false;
  const result = await tracker.stopAndVerify([], { deadlineMs: 500 });
  assert.equal(result.verified, true);
  assert.deepEqual(result.remaining, []);
  assert.equal(result.reason, null);
});

test("process-tree cleanup reports unverified when a stop operation fails", async () => {
  const tracker = new ProcessTreeTracker(200, {
    listProcessesImpl: async () => [{ pid: 200, parentPid: 1, startedAt: "t0" }],
    stopProcessImpl: async (pid) => {
      throw new Error(`taskkill failed for process ${pid} (exit code 1): Access is denied.`);
    },
    stopProcessGroupImpl: () => undefined,
    attachJobImpl: async () => null,
    isAliveImpl: (pid) => pid === 200,
  });
  await tracker.start();
  const result = await tracker.stopAndVerify([], { deadlineMs: 200 });
  assert.equal(result.verified, false);
  assert.equal(result.remaining.some((item) => item.pid === 200), true);
  assert.match(result.reason ?? "", /taskkill failed for process 200/);
  assert.match(result.reason ?? "", /Access is denied/);
});

test("Windows process snapshots clean up a tracked child after its parent exits", async () => {
  if (process.platform !== "win32") {
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), "nightshift-dead-parent-"));
  const childPidPath = join(directory, "child.pid");
  const releasePath = join(directory, "release-child");
  const childScript = [
    "const { existsSync } = require('node:fs');",
    "const timer = setInterval(() => { if (existsSync(process.argv[1])) { clearInterval(timer); process.exit(0); } }, 25);",
  ].join("");
  const parentScript = [
    "const { spawn } = require('node:child_process');",
    "const { writeFileSync } = require('node:fs');",
    `const child = spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}, ${JSON.stringify(releasePath)}], { stdio: 'ignore', detached: true, windowsHide: true });`,
    "child.unref();",
    `writeFileSync(${JSON.stringify(childPidPath)}, String(child.pid));`,
    "setTimeout(() => process.exit(0), 6000);",
  ].join("");
  const parent = spawn(process.execPath, ["-e", parentScript], {
    stdio: "ignore",
    windowsHide: true,
  });
  assert.ok(parent.pid);
  const parentClosed = new Promise<void>((resolve) => parent.once("close", () => resolve()));
  let childPid = 0;
  let tracker: ProcessTreeTracker | null = null;
  try {
    tracker = new ProcessTreeTracker(parent.pid);
    await tracker.start();
    const childDeadline = Date.now() + 5_000;
    while (!childPid && Date.now() < childDeadline) {
      try {
        childPid = Number.parseInt(await readFile(childPidPath, "utf8"), 10);
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    assert.ok(childPid > 0, "parent did not report a child pid");
    const trackingDeadline = Date.now() + 2_000;
    while (!tracker.trackedProcesses().some((item) => item.pid === childPid) && Date.now() < trackingDeadline) {
      await tracker.snapshot();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(tracker.trackedProcesses().some((item) => item.pid === childPid), true);
    await parentClosed;
    assert.equal(processIsAlive(childPid), true);
    const result = await tracker.stopAndVerify([], { deadlineMs: 15_000 });
    assert.equal(result.verified, true, result.reason ?? "cleanup was not verified");
    assert.equal(processIsAlive(childPid), false);
  } finally {
    await writeFile(releasePath, "release", "utf8").catch(() => undefined);
    if (parent.exitCode === null && parent.signalCode === null) parent.kill();
    if (tracker) {
      await tracker.stopAndVerify([], { deadlineMs: 2_000 }).catch(() => undefined);
    }
    if (childPid > 0) {
      const deadline = Date.now() + 2_000;
      while (processIsAlive(childPid) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test("process-tree cleanup enforces overall deadline across hanging subprocess operations", async () => {
  const never = <T,>() => new Promise<T>(() => undefined);
  const tracker = new ProcessTreeTracker(300, {
    listProcessesImpl: never,
    stopProcessImpl: never,
    stopProcessGroupImpl: () => undefined,
    attachJobImpl: never,
    isAliveImpl: () => true,
  });
  const started = Date.now();
  const result = await tracker.stopAndVerify([{ pid: 300, startedAt: "t0" }], { deadlineMs: 150 });
  const elapsedMs = Date.now() - started;
  assert.equal(result.verified, false);
  assert.equal(result.remaining.some((item) => item.pid === 300), true);
  assert.match(result.reason ?? "", /deadline expired/i);
  assert.ok(elapsedMs < 1_000, `Expected cleanup deadline around 150ms, got ${elapsedMs}ms`);
});

test("process-tree cleanup reports unverified when a descendant refuses to stop before deadline", async () => {
  const tracker = new ProcessTreeTracker(400, {
    listProcessesImpl: async () => [{ pid: 400, parentPid: 1, startedAt: "t0" }],
    stopProcessImpl: async () => undefined,
    stopProcessGroupImpl: () => undefined,
    attachJobImpl: async () => null,
    isAliveImpl: (pid) => pid === 400,
  });
  await tracker.start();
  const result = await tracker.stopAndVerify([], { deadlineMs: 200 });
  assert.equal(result.verified, false);
  assert.equal(result.remaining.some((item) => item.pid === 400), true);
  assert.match(result.reason ?? "", /still running/i);
});

test("process-tree cleanup reports unverified when a hanging job helper misses the deadline", async () => {
  const tracker = new ProcessTreeTracker(500, {
    listProcessesImpl: async () => [],
    stopProcessImpl: async () => undefined,
    stopProcessGroupImpl: () => undefined,
    attachJobImpl: async () => ({
      close: () => new Promise<boolean>(() => undefined),
    }),
    isAliveImpl: () => false,
  });
  await tracker.start();
  // Let the attach microtask assign the job handle before stopping.
  await new Promise((resolve) => setImmediate(resolve));
  const started = Date.now();
  const result = await tracker.stopAndVerify([], { deadlineMs: 150 });
  const elapsedMs = Date.now() - started;
  assert.equal(result.verified, false);
  assert.match(result.reason ?? "", /deadline expired/i);
  assert.ok(elapsedMs < 1_000, `Expected helper close to respect deadline, got ${elapsedMs}ms`);
});

test("process-tree cleanup does not terminate a reused PID", async () => {
  let processStart = "original-start";
  const stopped: number[] = [];
  const stoppedGroups: number[] = [];
  const tracker = new ProcessTreeTracker(600, {
    listProcessesImpl: async () => [{ pid: 600, parentPid: 1, startedAt: processStart }],
    stopProcessImpl: async (pid) => {
      stopped.push(pid);
    },
    stopProcessGroupImpl: (pid) => {
      stoppedGroups.push(pid);
    },
    attachJobImpl: async () => null,
    isAliveImpl: (pid) => pid === 600,
  });
  await tracker.start();
  processStart = "reused-start";

  const result = await tracker.stopAndVerify([], { deadlineMs: 200 });

  assert.equal(result.verified, true);
  assert.deepEqual(stopped, []);
  assert.deepEqual(stoppedGroups, []);
  assert.deepEqual(result.tracked, [{ pid: 600, startedAt: "original-start" }]);
});

test("process-tree cleanup fails closed when process listing becomes unavailable", async () => {
  let unavailable = false;
  const stopped: number[] = [];
  const stoppedGroups: number[] = [];
  const listProcesses = async () => {
    if (unavailable) {
      throw new Error("process listing unavailable");
    }
    return [{ pid: 700, parentPid: 1, startedAt: "t0" }];
  };
  const tracker = new ProcessTreeTracker(700, {
    listProcessesImpl: listProcesses,
    stopProcessImpl: async (pid) => {
      stopped.push(pid);
    },
    stopProcessGroupImpl: (pid) => {
      stoppedGroups.push(pid);
    },
    attachJobImpl: async () => null,
    isAliveImpl: (pid) => pid === 700,
  });
  await tracker.start();
  unavailable = true;

  const result = await tracker.stopAndVerify([], { deadlineMs: 200 });

  assert.equal(result.verified, false);
  assert.match(result.reason ?? "", /process listing unavailable/);
  assert.deepEqual(stopped, []);
  assert.deepEqual(stoppedGroups, []);
});

test("process-tree cleanup does not adopt a PID missing from the initial process listing", async () => {
  const stopped: number[] = [];
  const tracker = new ProcessTreeTracker(800, {
    listProcessesImpl: async () => [],
    stopProcessImpl: async (pid) => {
      stopped.push(pid);
    },
    stopProcessGroupImpl: () => undefined,
    attachJobImpl: async () => null,
    isAliveImpl: (pid) => pid === 800,
  });
  await tracker.start();

  const result = await tracker.stopAndVerify([], { deadlineMs: 200 });

  assert.equal(result.verified, false);
  assert.match(result.reason ?? "", /Unable to verify identity for process 800/);
  assert.deepEqual(stopped, []);
});

test("process-tree cleanup rejects legacy PID-only identity records", async () => {
  const stopped: number[] = [];
  const tracker = new ProcessTreeTracker(900, {
    listProcessesImpl: async () => [{ pid: 900, parentPid: 1, startedAt: "reused-start" }],
    stopProcessImpl: async (pid) => {
      stopped.push(pid);
    },
    stopProcessGroupImpl: () => undefined,
    attachJobImpl: async () => null,
    isAliveImpl: (pid) => pid === 900,
  });

  const result = await tracker.stopAndVerify([{ pid: 900, startedAt: "alive-900" }], { deadlineMs: 200 });

  assert.equal(result.verified, false);
  assert.match(result.reason ?? "", /Unable to verify identity for process 900/);
  assert.deepEqual(stopped, []);
});
