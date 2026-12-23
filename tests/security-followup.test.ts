import { PassThrough } from "node:stream";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCommand } from "../src/adapters/process.js";
import { CommandOutputLimitError, STDOUT_LIMIT } from "../src/adapters/bounded-output.js";
import { withCleanup } from "../src/adapters/temporary-directory.js";
import { assertWorktreeFingerprint, worktreeFingerprint } from "../src/adapters/worktree-fingerprint.js";
import { commitIsolatedChanges } from "../src/adapters/git.js";
import { writeFixReport, type FixAttemptReport } from "../src/fix/engine.js";
import { createTirionFixRunner, tirionBuildArgs } from "../src/fix/tirion-runner.js";
import { assertGenuineFixEvidence, parseTirionJsonl, summarizeToolEvidence } from "../src/fix/tools.js";
import { isIssueKey, issueEvidencePath } from "../src/scan/identifiers.js";
import { parseAndTriageIssue } from "../src/scan/parse.js";
import { processLiveness } from "../src/workflow/state.js";
import { writeIssueProcessingState } from "../src/workflow/issue-state.js";
import { redlinePaths } from "../src/paths.js";

async function inDirectory(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "nightshift-followup-"));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test("matching subprocess claims cannot authorize a fix", () => {
  const events = [
    ["tool_call_started", "read_file", "r"],
    ["tool_call_completed", "read_file", "r"],
    ["tool_call_started", "apply_patch", "e"],
    ["tool_call_completed", "apply_patch", "e"],
  ].map(([type, name, id]) => JSON.stringify({ type, data: {
    tool_name: name, call_id: id, status: type === "tool_call_started" ? "started" : "success",
    arguments: { path: "src/a.ts" }, content: { path: "src/a.ts" },
  } })).join("\n");
  const evidence = summarizeToolEvidence(parseTirionJsonl(events));
  assert.throws(() => assertGenuineFixEvidence(evidence, 2, 40, "src/a.ts"), /provenance/);
});

test("database credentials are removed from persisted fix reports", async () => {
  await inDirectory(async root => {
    const report: FixAttemptReport = {
      started: true, status: "failed", reason: 'pwd="fixture quoted value" ' +
        "postgresql+asyncpg://fixture:example@localhost/db?password=fixture-query " +
        "mysql+pymysql://fixture:example@localhost/db mongodb+srv://fixture:example@localhost/db " +
        "redis://localhost/0?password=fixture-query",
      issueKey: null, branch: null, worktreePath: null, changedFiles: [], testPassed: false,
      toolCalls: 0, defaultBranchShaBefore: "", defaultBranchShaAfter: "", evidenceDir: null,
    };
    const paths = redlinePaths(root);
    await writeFixReport(paths, report);
    const body = await readFile(join(paths.evidence, "phase-2c-fix-report.json"), "utf8");
    assert.doesNotMatch(body, /fixture quoted value|fixture-query|fixture:example|asyncpg:\/\//);
    assert.equal(JSON.parse(body).status, "failed");
  });
});

test("issue identifiers reject traversal without normalization", () => {
  for (const key of ["../x", "a/b", "a\\\\b", "/absolute", "C:drive", "..", "a%2fb"]) {
    assert.equal(isIssueKey(key), false);
    assert.throws(() => issueEvidencePath("evidence", key));
    const issue = parseAndTriageIssue({ key, rule: "r", severity: "MAJOR", type: "BUG",
      component: "project:src/a.ts", message: "fixture", status: "OPEN" }, "project");
    assert.equal(issue.eligibleForPhase2C, false);
  }
  assert.equal(isIssueKey("abc_123-xyz"), true);
});

test("permission denied is not proof of a dead process", t => {
  const mocked = t.mock.method(process, "kill", () => {
    throw Object.assign(new Error("denied"), { code: "EPERM" });
  });
  assert.equal(processLiveness(1234), "unknown");
  mocked.mock.restore();
});

test("failed issue-state replacement cleans up its temporary file", async () => {
  await inDirectory(async root => {
    await mkdir(join(root, "issue-processing.json"));
    await assert.rejects(writeIssueProcessingState(root, {
      version: 1, repository: "owner/repo", projectKey: "project", issues: {},
    }));
    assert.deepEqual(await readdir(root), ["issue-processing.json"]);
  });
});

test("cleanup preserves both errors and successful values", async () => {
  const primary = new Error("primary");
  const cleanup = new Error("cleanup");
  await assert.rejects(withCleanup(async () => { throw primary; }, async () => { throw cleanup; }),
    (error: unknown) => error instanceof AggregateError && error.errors[0] === primary && error.errors[1] === cleanup);
  const diagnostics: string[] = [];
  assert.equal(await withCleanup(async () => 42, async () => { throw cleanup; }, m => diagnostics.push(m)), 42);
  assert.equal(diagnostics.length, 1);
});

test("private prompt is absent from process arguments even on spawn failure", async () => {
  await inDirectory(async root => {
    const prompt = "synthetic private source excerpt";
    const request = { executable: "fixture", worktreePath: root, prompt, evidenceDir: root,
      timeoutSeconds: 1, provider: "fixture", model: "fixture" };
    assert.equal(tirionBuildArgs(request, join(root, "result.json")).some(arg => arg.includes(prompt)), false);
    let called = false;
    const runner = createTirionFixRunner({ spawnOwnedProcess: async (_command, args) => {
      called = true;
      assert.equal(args.some(arg => arg.includes(prompt)), false);
      throw new Error("synthetic spawn failure");
    } });
    await assert.rejects(runner(request), /synthetic spawn failure/);
    assert.equal(called, true);
  });
});

test("output overflow rejects instead of returning a truncated prefix", async () => {
  await assert.rejects(runCommand(process.execPath, ["-e",
    "process.stdout.write(Buffer.alloc(" + (STDOUT_LIMIT + 1) + ", 120)); setInterval(() => {}, 1000)"],
    { timeoutMs: 15000 }), (error: unknown) => error instanceof CommandOutputLimitError);
});

test("post-test and pre-staging worktree changes are rejected", async () => {
  await inDirectory(async root => {
    const git = async (...args: string[]) => {
      const result = await runCommand("git", ["-C", root, ...args]);
      assert.equal(result.exitCode, 0, result.stderr);
    };
    await git("init");
    await git("checkout", "-b", "redline/fix-fixture");
    await mkdir(join(root, "tests"));
    await writeFile(join(root, "tests", "guard.ts"), "original");
    await git("add", ".");
    await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "commit", "-m", "fixture");
    const before = await worktreeFingerprint(root);
    await writeFile(join(root, "tests", "guard.ts"), "modified during tests");
    await assert.rejects(assertWorktreeFingerprint(root, before), /Worktree changed/);
    await assert.rejects(commitIsolatedChanges({ worktreePath: root, defaultBranch: "main",
      message: "fixture", expectedFingerprint: before }), /Worktree changed/);
    const staged = await runCommand("git", ["-C", root, "diff", "--cached", "--name-only"]);
    assert.equal(staged.stdout.trim(), "");
  });
});

test("Tirion overflow closes the owned child and omits its output", async () => {
  await inDirectory(async root => {
    let closed = false;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const runner = createTirionFixRunner({
      spawnOwnedProcess: async () => {
        setTimeout(() => stdout.write(Buffer.alloc(STDOUT_LIMIT + 1, 120)), 0);
        return { pid: 12345, stdout, stderr, exit: new Promise<number | null>(() => undefined),
          close: async () => { closed = true; } };
      },
      beginProcessTracking: async () => ({
        stopAndVerify: async () => ({ verified: true, remaining: [], tracked: [], reason: null }),
      }),
      timeoutGraceMs: 100,
      cleanupTimeoutMs: 1000,
    });
    const result = await runner({ executable: "fixture", worktreePath: root, prompt: "private fixture",
      evidenceDir: root, timeoutSeconds: 10, provider: "fixture", model: "fixture" });
    assert.equal(closed, true);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.error ?? "", /exceeded/);
    assert.doesNotMatch(await readFile(result.stdoutPath, "utf8"), /xxxxxxxx/);
  });
});
