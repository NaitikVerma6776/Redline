import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { spawn } from "node:child_process";

test("offline test command excludes live SonarCloud and GitHub tests", async () => {
  const pkg = JSON.parse(await readFile(join(process.cwd(), "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  assert.match(pkg.scripts["test:offline"] ?? "", /--test-skip-pattern/);
  assert.match(pkg.scripts["test:live"] ?? "", /--test-name-pattern/);
  assert.match(pkg.scripts.test ?? "", /tests\/\*\.test\.ts/);

  const env = { ...process.env };
  delete env.SONAR_TOKEN;
  delete env.SONARQUBE_TOKEN;
  delete env.GITHUB_TOKEN;
  delete env.GH_TOKEN;
  delete env.NODE_TEST_CONTEXT;
  const result = await new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--test",
        "--test-concurrency=1",
        "--test-skip-pattern",
        "^live ",
        "tests/phase2a.test.ts",
        "tests/phase2b.test.ts",
        "tests/phase2d.test.ts",
      ],
      { cwd: process.cwd(), env, windowsHide: true },
    );
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /git adapter creates an isolated worktree/);
  assert.match(result.stdout, /valid issue parsing preserves genuine Sonar fields/);
  assert.match(result.stdout, /untrusted provenance blocks proposal before branch push, PR creation, or merge/);
  assert.equal(result.stdout.includes("live adapter check uses real Omega"), false);
  assert.equal(result.stdout.includes("live read-only scan of nightshift"), false);
  assert.equal(result.stdout.includes("live GitHub write access"), false);
  assert.equal(result.stdout.includes("live production propose path"), false);
});
