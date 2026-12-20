import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { closeHelperProcess } from "../src/adapters/process-tree.js";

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
