import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { redactSerializedJson, redactText, serializePrivateState, serializeRedactedJson } from "../src/log.js";
import { githubCliEnvironment } from "../src/adapters/process.js";
import { classifyWindowsSpawnFailure } from "../src/adapters/owned-process.js";
import { removeTemporaryDirectory, withTemporaryDirectory } from "../src/adapters/temporary-directory.js";
import { loadDashboardSnapshot } from "../src/dashboard/snapshot.js";
import { parseTirionJsonl, summarizeToolEvidence } from "../src/fix/tools.js";
import { createTirionFixRunner, summarizeTirionDiagnostic } from "../src/fix/tirion-runner.js";
import { redlinePaths } from "../src/paths.js";
import { isTransientFailure, isRetryableFixFailure } from "../src/workflow/retry.js";

test("structured redaction handles escaped quotes without corrupting JSON", () => {
  const secret = 'fixture "quoted" \\ credential';
  const raw = JSON.stringify({ password: secret, nested: { Authorization: "Bearer fixture-value" }, message: "tests passed" });
  const result = JSON.parse(redactSerializedJson(raw, 2));
  assert.equal(result.password, "[redacted]");
  assert.equal(result.nested.Authorization, "[redacted]");
  assert.equal(result.message, "tests passed");
  assert.equal(JSON.stringify(result).includes("quoted"), false);
  assert.deepEqual(JSON.parse(serializeRedactedJson({ command: "npm test", api_key: secret })),
    { command: "npm test", api_key: "[redacted]" });
});

test("JWT fields and plain-text assignments are redacted without hiding nearby diagnostics", () => {
  const structured = JSON.parse(redactSerializedJson(JSON.stringify({
    jwt: "fixture-jwt-root",
    nested: { JWT: "fixture-jwt-nested", message: "useful nested diagnostic" },
    message: "useful diagnostic",
  })));
  assert.equal(structured.jwt, "[redacted]");
  assert.equal(structured.nested.JWT, "[redacted]");
  assert.equal(structured.nested.message, "useful nested diagnostic");
  assert.equal(structured.message, "useful diagnostic");

  const textCases: ReadonlyArray<readonly [input: string, fixture: string]> = [
    ["jwt=fixture-jwt-equals operation completed", "fixture-jwt-equals"],
    ["jwt: fixture-jwt-colon operation completed", "fixture-jwt-colon"],
    ['jwt="fixture-jwt-quoted" operation completed', "fixture-jwt-quoted"],
  ];
  for (const [input, fixture] of textCases) {
    const output = redactText(input);
    assert.equal(output.includes(fixture), false);
    assert.match(output, /jwt[:=]\s*"?\[redacted\]/i);
    assert.match(output, /operation completed/);
  }
});
test("JWT YAML block values are redacted while surrounding diagnostics remain readable", () => {
  const output = redactText("status: healthy\njwt: |\n  fixture-jwt-yaml-line-one\n  fixture-jwt-yaml-line-two\nnext: useful diagnostic");
  assert.equal(output.includes("fixture-jwt-yaml-line-one"), false);
  assert.equal(output.includes("fixture-jwt-yaml-line-two"), false);
  assert.match(output, /jwt: \|\n\[redacted\]/);
  assert.match(output, /status: healthy/);
  assert.match(output, /next: useful diagnostic/);
});
test("multiline credentials and incomplete private keys are omitted", () => {
  const raw = JSON.stringify({ password: "fixture-line-one\nfixture-line-two",
    detail: "-----BEGIN PRIVATE KEY-----\nfixture-key-material\ntruncated", message: "diagnostic" });
  const safe = redactSerializedJson(raw);
  for (const value of ["fixture-line-one", "fixture-line-two", "fixture-key-material", "truncated"]) {
    assert.equal(safe.includes(value), false);
  }
  assert.match(safe, /diagnostic/);
  assert.equal(redactText("password=\"first\nsecond\"").includes("second"), false);
  assert.equal(redactText("password: |\n  fixture-line-one\n  fixture-line-two\nnext: safe").includes("fixture-line-two"), false);
});

test("malformed JSON is replaced with valid safe JSON and private state is never silently changed", () => {
  const malformed = '{"key":"-----BEGIN PRIVATE KEY-----\nfixture-material';
  const safe = redactSerializedJson(malformed, 2);
  assert.equal(JSON.parse(safe).redacted, true);
  assert.equal(safe.includes("fixture-material"), false);
  assert.throws(() => serializePrivateState({ password: "fixture-material" }), /write refused/);
  assert.deepEqual(JSON.parse(serializePrivateState({ workflowId: "shift-1" })), { workflowId: "shift-1" });
  const cyclic: { self?: unknown; password: string } = { password: "fixture-material" };
  cyclic.self = cyclic;
  const fallback = serializeRedactedJson(cyclic);
  assert.equal(JSON.parse(fallback).redacted, true);
  assert.equal(fallback.includes("fixture-material"), false);
});

test("transient provider failures survive diagnostic classification", () => {
  for (const message of ["HTTP 429", "HTTP 502", "HTTP 504", "ECONNRESET", "network connectivity failure"]) {
    const classified = summarizeTirionDiagnostic(message);
    assert.ok(classified);
    assert.equal(isTransientFailure(classified), true, message);
    assert.equal(isRetryableFixFailure({ status: "failed", reason: classified, changedFiles: [] }), true);
    assert.equal(isRetryableFixFailure({ status: "failed", reason: classified, changedFiles: ["src/a.ts"] }), false);
  }
  assert.equal(isTransientFailure(summarizeTirionDiagnostic("HTTP 401")), false);
});

test("temporary cleanup retries file locks and reports persistent failures", async () => {
  let attempts = 0;
  const delays: number[] = [];
  await removeTemporaryDirectory("fixture", {
    remove: async () => {
      attempts++;
      if (attempts < 3) throw Object.assign(new Error("locked"), { code: "EPERM" });
    },
    sleep: async ms => { delays.push(ms); },
  });
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [25, 50]);
  attempts = 0;
  await assert.rejects(removeTemporaryDirectory("fixture", {
    remove: async () => { attempts++; throw Object.assign(new Error("locked"), { code: "EBUSY" }); },
    sleep: async () => undefined,
  }), /cleanup could not be verified/);
  assert.equal(attempts, 4);
});

test("temporary directories are removed when setup or disposal throws", async () => {
  for (const failure of ["spawn failure", "timeout", "disposal failure"]) {
    let directory = "";
    await assert.rejects(withTemporaryDirectory("nightshift-cleanup-test-", async path => {
      directory = path;
      try {
        if (failure !== "disposal failure") throw new Error(failure);
      } finally {
        if (failure === "disposal failure") throw new Error(failure);
      }
    }), new RegExp(failure));
    assert.ok(directory);
    await assert.rejects(access(directory));
  }
});

test("Tirion cleans private result directories on spawn failure and timeout", async () => {
  const root = await mkdtemp(join(tmpdir(), "nightshift-runner-cleanup-"));
  try {
    for (const mode of ["spawn", "timeout"] as const) {
      let resultPath = "";
      const runner = createTirionFixRunner({
        timeoutGraceMs: 0,
        spawnOwnedProcess: async (_command, args) => {
          resultPath = args[args.indexOf("--result-file") + 1]!;
          if (mode === "spawn") throw new Error("fixture spawn failure");
          return {
            pid: 12345, stdout: new PassThrough(), stderr: new PassThrough(),
            exit: new Promise<number | null>(() => undefined), close: async () => undefined,
          };
        },
        beginProcessTracking: async () => ({
          stopAndVerify: async () => ({ verified: true, remaining: [], tracked: [], reason: null }),
        }),
      });
      const result = runner({ executable: "fixture", worktreePath: root, prompt: "fixture",
        evidenceDir: root, timeoutSeconds: 0, provider: "fixture", model: "fixture" });
      if (mode === "spawn") await assert.rejects(result, /spawn failure/);
      else assert.equal((await result).timedOut, true);
      assert.ok(resultPath);
      await assert.rejects(access(dirname(resultPath)));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("tool events reject malformed fields and omit arbitrary content", () => {
  const token = "ghp_" + "A".repeat(24);
  const start = { type: "tool_call_started", data: { name: "read_file", call_id: "read-1", arguments: { path: "src/a.ts" } } };
  const complete = { type: "tool_call_completed", data: { name: "read_file", call_id: "read-1", status: "Success",
    content: { path: "src/a.ts", text: token, unexpected: { path: "private.txt" } }, injected: token } };
  const evidence = summarizeToolEvidence(parseTirionJsonl([start, complete].map(item => JSON.stringify(item)).join("\n")));
  assert.equal(evidence.readCalls, 1);
  assert.equal(evidence.editCalls, 0);
  assert.deepEqual(evidence.events[1]?.paths, ["src/a.ts"]);
  assert.equal(JSON.stringify(evidence).includes(token), false);
  assert.equal(JSON.stringify(evidence).includes("private.txt"), false);
  for (const data of [
    { name: { value: token }, status: "Success" },
    { name: "apply_patch", call_id: { token }, status: "Success" },
    { name: "apply_patch", call_id: "x".repeat(129), status: "Success" },
    { name: "apply_patch", call_id: "edit-1", status: { token } },
  ]) {
    assert.throws(() => parseTirionJsonl(JSON.stringify({ type: "tool_call_completed", data })), /Invalid Tirion/);
  }
  assert.throws(() => summarizeToolEvidence([{ type: "tool_call_completed", name: "unknown",
    status: "Success", callId: null, paths: [], resultSummary: null }]), /Invalid tool event/);
});

test("dashboard filters legacy persisted data and describes filtering honestly", async () => {
  const root = await mkdtemp(join(tmpdir(), "nightshift-dashboard-privacy-"));
  try {
    const paths = redlinePaths(root);
    await mkdir(paths.evidence, { recursive: true });
    const token = "ghp_" + "B".repeat(24);
    await writeFile(join(paths.evidence, "phase-2b-scan-report.json"), JSON.stringify({
      scannerStatus: "success", scannedAt: new Date().toISOString(), totalIssues: 1,
      issues: [{ key: "fixture:1", severity: "password=" + token }],
    }));
    const snapshot = await loadDashboardSnapshot({ paths, stallMs: 60_000, refreshMs: 5_000 });
    assert.equal(snapshot.history.items.length, 1);
    assert.equal(JSON.stringify(snapshot).includes(token), false);
    assert.match(snapshot.safety.secretRedaction, /best.effort/i);
    assert.match(snapshot.safety.secretRedaction, /review/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("GitHub CLI receives only explicitly allowed environment entries", () => {
  const env = githubCliEnvironment({
    Path: "C:\\Windows\\System32", SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\fixture",
    GH_TOKEN: "fixture-gh", GITHUB_TOKEN: "fixture-github", SONAR_TOKEN: "fixture-sonar",
    OPENAI_API_KEY: "fixture-openai", OMEGA_STORE_KEY: "fixture-store", NODE_OPTIONS: "--require unsafe",
  });
  assert.equal(env.Path, "C:\\Windows\\System32");
  assert.equal(env.SystemRoot, "C:\\Windows");
  assert.equal(env.GH_TOKEN, "fixture-gh");
  assert.equal(env.GITHUB_TOKEN, "fixture-github");
  for (const key of ["SONAR_TOKEN", "OPENAI_API_KEY", "OMEGA_STORE_KEY", "NODE_OPTIONS"]) {
    assert.equal(env[key], undefined);
  }
});

test("tool paths are restricted to the managed workspace", () => {
  const paths = ["C:\\work\\src\\a.ts", "C:\\private\\secret.txt", "../outside.ts"];
  const lines = paths.map((path, index) => ({
    type: "tool_call_started", data: { name: "read_file", call_id: "read-" + index, arguments: { path } },
  })).map(item => JSON.stringify(item)).join("\n");
  const events = parseTirionJsonl(lines, "C:\\work");
  assert.deepEqual(events[0]?.paths, ["src/a.ts"]);
  assert.deepEqual(events[1]?.paths, []);
  assert.deepEqual(events[2]?.paths, []);
});

test("failed tool calls cannot count as successful edits", () => {
  const lines = [
    { type: "tool_call_started", data: { name: "apply_patch", call_id: "edit-1" } },
    { type: "tool_call_completed", data: { name: "apply_patch", call_id: "edit-1", status: "failed" } },
  ].map(item => JSON.stringify(item)).join("\n");
  const evidence = summarizeToolEvidence(parseTirionJsonl(lines));
  assert.equal(evidence.toolCalls, 1);
  assert.equal(evidence.editCalls, 0);
});

test("Windows helper errors retain safe stage and code without raw output", () => {
  const message = classifyWindowsSpawnFailure("AssignProcessToJobObject failed: 5 fixture-private-output");
  assert.match(message, /AssignProcessToJobObject/);
  assert.match(message, /Win32 5/);
  assert.equal(message.includes("fixture-private-output"), false);
  assert.equal(classifyWindowsSpawnFailure("fixture-private-output").includes("fixture-private-output"), false);
});
