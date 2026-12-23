import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnOwnedProcess } from "../src/adapters/owned-process.js";

test("Windows owned helpers preserve arguments, streams and child exit codes across launches", {
  skip: process.platform !== "win32",
  timeout: 90_000,
}, async () => {
  for (let iteration = 0; iteration < 5; iteration += 1) {
    const args = ["", "two words", 'quote"and\\slash', "trailing slash \\", "Unicode café 日本語"];
    const child = await spawnOwnedProcess(process.execPath, [
      "-e",
      "process.stdout.write(JSON.stringify(process.argv.slice(1))); process.stderr.write('child stderr'); process.exitCode = 7",
      "--",
      ...args,
    ]);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    assert.ok(child.pid > 0);
    assert.equal(await child.exit, 7);
    assert.deepEqual(JSON.parse(Buffer.concat(stdout).toString()), args);
    assert.match(Buffer.concat(stderr).toString(), /child stderr/);
    await child.close();
  }
});
