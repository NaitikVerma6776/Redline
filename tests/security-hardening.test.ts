import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { createCheckpointSaver } from "../src/checkpoint-file.js";
import { startDashboardServer } from "../src/dashboard/server.js";
import { sanitizeTestRunResult, formatTestEvidence } from "../src/adapters/tests.js";
import { runCommand } from "../src/adapters/process.js";
import { CommandOutputLimitError, STDOUT_LIMIT } from "../src/adapters/bounded-output.js";
import { writeFixReport, type FixAttemptReport } from "../src/fix/engine.js";
import { loadBoundEvidence } from "../src/fix/evidence-identity.js";
import { assertGenuineFixEvidence, assertToolChangesMatch, parseTirionJsonl, summarizeToolEvidence } from "../src/fix/tools.js";
import { createTirionFixRunner } from "../src/fix/tirion-runner.js";
import { appendRunLog, redactSecrets } from "../src/log.js";
import { writePrivateAtomic } from "../src/private-file.js";
import { redlinePaths } from "../src/paths.js";
import { createWorkflowState, writeWorkflowState } from "../src/workflow/state.js";

async function inDirectory(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "nightshift-boundaries-"));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test("credential URIs and malformed structured output are omitted at evidence boundaries", async () => {
  await inDirectory(async root => {
    const uris = [
      "postgresql://fixture:db-pass-1@localhost/app",
      "mysql://fixture:db-pass-2@localhost/app",
      "mongodb+srv://fixture:db-pass-3@localhost/app",
      "redis://fixture:db-pass-4@localhost/0",
    ];
    const nested = JSON.stringify({ nested: { password: 'escaped "credential" value', jwt: "fixture-jwt-log" }, message: "diagnostic" });
    const malformed = '{"password":{"value":"unterminated-fixture';
    const result = sanitizeTestRunResult({
      command: "npm test", exitCode: 2, passed: false, timedOut: false,
      stdout: uris.join("\n") + "\nDATABASE_URL=opaque-fixture-value",
      stderr: malformed,
    });
    const output = formatTestEvidence(result);
    await writeFile(join(root, "test-output.txt"), output);
    await appendRunLog(join(root, "run.jsonl"), { event: "test", detail: nested, output });
    const paths = redlinePaths(root);
    const report: FixAttemptReport = {
      started: true, status: "failed", reason: uris.join(" ") + " jwt=fixture-jwt-report", issueKey: null, branch: null,
      worktreePath: null, changedFiles: [], testPassed: false, toolCalls: 0,
      defaultBranchShaBefore: "", defaultBranchShaAfter: "", evidenceDir: null,
    };
    await writeFixReport(paths, report);
    const persisted = [
      await readFile(join(root, "test-output.txt"), "utf8"),
      await readFile(join(root, "run.jsonl"), "utf8"),
      await readFile(join(paths.evidence, "phase-2c-fix-report.json"), "utf8"),
    ].join("\n");
    for (const secret of ["db-pass-1", "db-pass-2", "db-pass-3", "db-pass-4", "opaque-fixture-value", "unterminated-fixture", "credential", "fixture-jwt-log", "fixture-jwt-report"]) {
      assert.equal(persisted.includes(secret), false, secret);
    }
    assert.match(persisted, /diagnostic/);
    assert.equal(result.exitCode, 2);
    assert.equal(redactSecrets(malformed).includes("unterminated-fixture"), false);
  });
});

function event(type: string, name: string, id: string, path: string) {
  return { type, data: { name, call_id: id, ...(type === "tool_call_started"
    ? { arguments: { path } } : { status: "Success", content: { path } }) } };
}
function evidence(lines: ReturnType<typeof event>[]) {
  return summarizeToolEvidence(parseTirionJsonl(lines.map(line => JSON.stringify(line)).join("\n")));
}

test("forged tool sequences cannot pass fix evidence validation", () => {
  const rs = event("tool_call_started", "read_file", "r", "src/a.ts");
  const rc = event("tool_call_completed", "read_file", "r", "src/a.ts");
  const es = event("tool_call_started", "apply_patch", "e", "src/a.ts");
  const ec = event("tool_call_completed", "apply_patch", "e", "src/a.ts");
  assert.throws(() => evidence([rc]), /Orphan/);
  assert.throws(() => evidence([rs, event("tool_call_completed", "read_file", "other", "src/a.ts")]), /Orphan/);
  assert.throws(() => evidence([rs, rs]), /Duplicate/);
  assert.throws(() => evidence([rs, rc, rc]), /Orphan/);
  const reordered = evidence([es, ec, rs, rc]);
  assert.throws(() => assertGenuineFixEvidence(reordered, 2, 40, "src/a.ts"), /before investigating/);
  const paired = evidence([rs, rc, es, ec]);
  assert.throws(() => assertGenuineFixEvidence(paired, 2, 40, "src/a.ts"), /provenance/);
  assertToolChangesMatch(paired, ["src/a.ts"]);
  // Even perfectly paired claims cannot establish an edit without a real diff.
  assert.throws(() => assertToolChangesMatch(paired, []), /does not match/);
  assert.throws(() => assertToolChangesMatch(paired, ["src/other.ts"]), /does not match/);
  assert.throws(() => assertToolChangesMatch(paired, ["src/a.ts", "src/other.ts"]), /not accounted/);
  const mismatchedRead = evidence([
    rs, event("tool_call_completed", "read_file", "r", "src/other.ts"), es, ec,
  ]);
  assert.throws(() => assertGenuineFixEvidence(mismatchedRead, 2, 40, "src/a.ts"));
});

test("persisted evidence is revalidated on recovery", async () => {
  await inDirectory(async root => {
    const identity = { workflowId: "w", issueKey: "issue", worktreePath: root,
      attemptId: "a", baseSha: "base", repoPath: root };
    const paired = evidence([
      event("tool_call_started", "read_file", "r", "src/a.ts"),
      event("tool_call_completed", "read_file", "r", "src/a.ts"),
      event("tool_call_started", "apply_patch", "e", "src/a.ts"),
      event("tool_call_completed", "apply_patch", "e", "src/a.ts"),
    ]);
    await writeFile(join(root, "identity.json"), JSON.stringify(identity));
    await writeFile(join(root, "tool-events.json"), JSON.stringify(paired));
    assert.equal((await loadBoundEvidence(root, identity)).editCalls, 1);
    await writeFile(join(root, "tool-events.json"), JSON.stringify({ ...paired, events: paired.events.slice(1) }));
    await assert.rejects(loadBoundEvidence(root, identity), /Orphan/);
    await writeFile(join(root, "tool-events.json"), "{malformed");
    await assert.rejects(loadBoundEvidence(root, identity), /not valid JSON/);
  });
});

test("checkpoint and workflow writes do not follow the former predictable temporary path", async () => {
  await inDirectory(async root => {
    const target = join(root, "checkpoint.json");
    const sentinel = join(root, "sentinel");
    await writeFile(sentinel, "unchanged");
    await link(sentinel, target + ".tmp");
    const save = createCheckpointSaver(target);
    await save({ kind: "workflow.checkpointed", workflowRunId: "run-1",
      checkpoint: { phase: "test" } } as unknown as Parameters<typeof save>[0]);
    assert.equal(await readFile(sentinel, "utf8"), "unchanged");
    assert.equal(JSON.parse(await readFile(target, "utf8")).workflowRunId, "run-1");
    const state = createWorkflowState({ workflowId: "w", shiftId: "s", repository: "fixture/repo", projectKey: "fixture" });
    await writeWorkflowState(join(root, "state.json"), state);
    const directoryTarget = join(root, "directory");
    await mkdir(directoryTarget);
    await assert.rejects(writePrivateAtomic(directoryTarget, "cannot replace a directory"));
    assert.equal((await readdir(root)).some(name => name.startsWith(".nightshift-")), false);
  });
});

test("command output overflow fails closed while preserving the exit status", async () => {
  const ordinary = await runCommand(process.execPath, ["-e", "process.stdout.write('diagnostic')"], { timeoutMs: 10000 });
  assert.equal(ordinary.stdout, "diagnostic");
  assert.equal(ordinary.exitCode, 0);
  await assert.rejects(
    runCommand(process.execPath, ["-e", "process.stdout.write(Buffer.alloc(" + (STDOUT_LIMIT + 1) + "))"], { timeoutMs: 10000 }),
    (error: unknown) => error instanceof CommandOutputLimitError && error.exitCode === 0 && !error.timedOut,
  );
});

test("oversized Tirion output cannot produce a successful fix or persist a partial transcript", async () => {
  await inDirectory(async root => {
    const runner = createTirionFixRunner({
      spawnOwnedProcess: async () => {
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const exit = new Promise<number>(resolve => setImmediate(() => {
          stdout.write(Buffer.alloc(4 * 1024 * 1024 + 1, 65));
          resolve(0);
        }));
        return { pid: 12345, stdout, stderr, exit, close: async () => undefined };
      },
      beginProcessTracking: async () => ({ stopAndVerify: async () => ({
        verified: true, remaining: [], tracked: [], reason: null,
      }) }),
    });
    const result = await runner({ executable: "fixture", worktreePath: root, prompt: "fixture",
      evidenceDir: root, timeoutSeconds: 10, provider: "fixture", model: "fixture" });
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.evidence.toolCalls, 0);
    const summary = await readFile(join(root, "tirion-result.json"), "utf8");
    assert.match(summary, /output_limit/);
    assert.ok(summary.length < 500);
  });
});

function get(port: number, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path: "/api/snapshot", headers }, response => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("dashboard rejects foreign hosts and origins and filters legacy data", async () => {
  await inDirectory(async root => {
    const paths = redlinePaths(root);
    await mkdir(paths.evidence, { recursive: true });
    await writeFile(join(paths.evidence, "phase-2b-scan-report.json"), JSON.stringify({
      scannerStatus: "success", scannedAt: new Date().toISOString(), totalIssues: 1,
      issues: [{ key: "fixture:1", severity: "postgresql://fixture:db-pass-legacy@localhost/app" }],
    }));
    await assert.rejects(startDashboardServer({ paths, port: 0, stallMs: 60000, refreshMs: 5000, host: "0.0.0.0" }), /loopback/);
    const server = await startDashboardServer({ paths, port: 0, stallMs: 60000, refreshMs: 5000 });
    try {
      const host = "127.0.0.1:" + server.port;
      const local = await get(server.port, { Host: host });
      assert.equal(local.status, 200);
      assert.equal(local.body.includes("db-pass-legacy"), false);
      assert.equal((await get(server.port, { Host: "attacker.example:" + server.port })).status, 403);
      assert.equal((await get(server.port, { Host: host, Origin: "https://attacker.example" })).status, 403);
    } finally { await server.close(); }
  });
});
