import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { OwnedProcess } from "../src/adapters/owned-process.js";
import type { ProcessCleanupResult } from "../src/adapters/process-tree.js";
import {
  createTirionFixRunner,
  type TirionFixRequest,
} from "../src/fix/tirion-runner.js";

function request(evidenceDir: string): TirionFixRequest {
  return {
    executable: "fixture-tirion",
    worktreePath: evidenceDir,
    prompt: "fixture",
    evidenceDir,
    timeoutSeconds: 0,
    provider: "fixture",
    model: "fixture",
  };
}

function neverExitingChild(close: () => Promise<void>): OwnedProcess {
  return {
    pid: 12345,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exit: new Promise<number | null>(() => undefined),
    close,
  };
}

function verifiedCleanup(verified: boolean): ProcessCleanupResult {
  return {
    verified,
    remaining: [],
    tracked: [],
    reason: verified ? null : "Process termination could not be verified.",
  };
}

test("Tirion timeout settles when child close and process cleanup fail", async () => {
  const evidenceDir = await mkdtemp(join(tmpdir(), "tirion-runner-close-hangs-"));
  let trackerCalls = 0;
  const runner = createTirionFixRunner({
    spawnOwnedProcess: async () => neverExitingChild(() => new Promise<void>(() => undefined)),
    beginProcessTracking: async () => ({
      stopAndVerify: async () => {
        trackerCalls += 1;
        throw new Error("process cleanup failed");
      },
    }),
    timeoutGraceMs: 5,
    cleanupTimeoutMs: 20,
  });

  try {
    const startedAt = Date.now();
    const result = await runner(request(evidenceDir));

    assert.ok(Date.now() - startedAt < 1_000);
    assert.equal(result.timedOut, true);
    assert.equal(result.cleanupVerified, false);
    assert.equal(trackerCalls, 1);
  } finally {
    await rm(evidenceDir, { recursive: true, force: true });
  }
});

test("Tirion timeout does not report cleanup verified when the owned helper fails to close", async () => {
  const evidenceDir = await mkdtemp(join(tmpdir(), "tirion-runner-close-fails-"));
  const runner = createTirionFixRunner({
    spawnOwnedProcess: async () =>
      neverExitingChild(async () => {
        throw new Error("owned helper did not exit");
      }),
    beginProcessTracking: async () => ({
      stopAndVerify: async () => verifiedCleanup(true),
    }),
    timeoutGraceMs: 5,
    cleanupTimeoutMs: 20,
  });

  try {
    const result = await runner(request(evidenceDir));

    assert.equal(result.timedOut, true);
    assert.equal(result.cleanupVerified, false);
  } finally {
    await rm(evidenceDir, { recursive: true, force: true });
  }
});

test("Tirion timeout reports cleanup verified after confirmed process-tree termination", async () => {
  const evidenceDir = await mkdtemp(join(tmpdir(), "tirion-runner-cleanup-succeeds-"));
  const runner = createTirionFixRunner({
    spawnOwnedProcess: async () => neverExitingChild(async () => undefined),
    beginProcessTracking: async () => ({
      stopAndVerify: async () => verifiedCleanup(true),
    }),
    timeoutGraceMs: 5,
    cleanupTimeoutMs: 20,
  });

  try {
    const result = await runner(request(evidenceDir));

    assert.equal(result.timedOut, true);
    assert.equal(result.cleanupVerified, true);
  } finally {
    await rm(evidenceDir, { recursive: true, force: true });
  }
});
