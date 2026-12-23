import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { formatTestEvidence, sanitizeTestRunResult } from "../src/adapters/tests.js";
import { createTirionFixRunner, extractTirionError } from "../src/fix/tirion-runner.js";
import { readIssueProcessingState, writeIssueProcessingState } from "../src/workflow/issue-state.js";
import { redactSecrets } from "../src/log.js";

test("redaction removes credential formats while retaining diagnostic text", () => {
  const token = "ghp_" + "A".repeat(24);
  const apiKey = "sk-" + "B".repeat(24);
  const key = "-----BEGIN PRIVATE KEY-----\nfixture-key-material\n-----END PRIVATE KEY-----";
  const text = [
    "tests: 3 passed",
    "Authorization: Bearer fixture-bearer-value",
    'password="fixture password value"',
    JSON.stringify({ api_key: "fixture-api-value", Authorization: "Basic fixture-basic-value" }),
    token, apiKey, key,
  ].join("\n");
  const safe = redactSecrets(text);
  for (const secret of [token, apiKey, "fixture-bearer-value", "fixture password value",
    "fixture-api-value", "fixture-basic-value", "fixture-key-material"]) {
    assert.equal(safe.includes(secret), false);
  }
  assert.match(safe, /tests: 3 passed/);
  assert.match(safe, /\[redacted/);
  assert.equal(redactSecrets(safe), safe);
  const json = redactSecrets(JSON.stringify({ password: "fixture value", message: "diagnostic" }));
  assert.deepEqual(JSON.parse(json), { password: "[redacted]", message: "diagnostic" });
});

test("test results and evidence retain status and useful output after redaction", () => {
  const previous = process.env.NIGHTSHIFT_TEST_SECRET;
  process.env.NIGHTSHIFT_TEST_SECRET = "fixture-environment-secret";
  try {
    const result = sanitizeTestRunResult({
      command: "npm run test:offline",
      exitCode: 2,
      timedOut: false,
      passed: false,
      stdout: "assertion failed: fixture-environment-secret",
      stderr: "password=fixture-password",
    });
    assert.equal(result.exitCode, 2);
    assert.equal(result.passed, false);
    assert.equal(result.timedOut, false);
    assert.match(result.stdout, /assertion failed/);
    const evidence = formatTestEvidence({ ...result, stderr: "Authorization: Bearer fixture-bearer" });
    assert.match(evidence, /exitCode=2/);
    assert.match(evidence, /timedOut=false/);
    for (const secret of ["fixture-environment-secret", "fixture-password", "fixture-bearer"]) {
      assert.equal(evidence.includes(secret), false);
    }
  } finally {
    if (previous === undefined) delete process.env.NIGHTSHIFT_TEST_SECRET;
    else process.env.NIGHTSHIFT_TEST_SECRET = previous;
  }
});

test("Tirion persists summaries without raw output or the agent result", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nightshift-redaction-test-"));
  const secret = "ghp_" + "C".repeat(24);
  let privateResultPath: string | undefined;
  try {
    const runner = createTirionFixRunner({
      spawnOwnedProcess: async (_command, args) => {
        privateResultPath = args[args.indexOf("--result-file") + 1];
        assert.ok(privateResultPath);
        await writeFile(privateResultPath, JSON.stringify({
          tools: { calls: 1 }, final_text: "raw-result-marker " + secret,
        }), "utf8");
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const exit = new Promise<number | null>((resolve) => {
          setImmediate(() => {
            stdout.write(JSON.stringify({ type: "tool_call_started", data: { name: "read_file", call_id: "read-1", arguments: { path: "src/a.ts" } } }) + "\n");
            stdout.write(JSON.stringify({
              type: "tool_call_completed",
              data: { name: "read_file", call_id: "read-1", status: "Success", content: { path: "src/a.ts", text: "raw-tool-marker " + secret } },
            }) + "\n");
            stderr.write("error: HTTP 503 token=" + secret);
            resolve(1);
          });
        });
        return { pid: 12345, stdout, stderr, exit, close: async () => undefined };
      },
      beginProcessTracking: async () => ({
        stopAndVerify: async () => ({ verified: true, remaining: [], tracked: [], reason: null }),
      }),
    });
    const result = await runner({
      executable: "fixture", worktreePath: dir, prompt: "fixture", evidenceDir: dir,
      timeoutSeconds: 10, provider: "fixture", model: "fixture",
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.timedOut, false);
    assert.equal(result.evidence.toolCalls, 1);
    assert.match(result.error ?? "", /503/);
    assert.equal((result.error ?? "").includes(secret), false);
    assert.ok(privateResultPath);
    await assert.rejects(access(privateResultPath));
    for (const name of ["tirion-stdout.jsonl", "tirion-stderr.txt", "tirion-result.json"]) {
      const content = await readFile(join(dir, name), "utf8");
      for (const raw of [secret, "raw-result-marker", "raw-tool-marker", "HTTP 503 token="]) {
        assert.equal(content.includes(raw), false);
      }
    }
    const summary = JSON.parse(await readFile(join(dir, "tirion-result.json"), "utf8")) as {
      exitCode: number; category: string;
    };
    assert.equal(summary.exitCode, 1);
    assert.equal(summary.category, "process_failed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unstructured stderr is classified without persisting its contents", () => {
  assert.equal(extractTirionError(null, "private unstructured marker"), "Tirion reported diagnostic output on stderr.");
  assert.match(extractTirionError(null, "provider HTTP 503 private marker") ?? "", /503/);
  assert.equal((extractTirionError(null, "provider HTTP 503 private marker") ?? "").includes("private marker"), false);
});

test("issue state redacts diagnostic errors at the write boundary", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nightshift-state-redaction-"));
  try {
    const state = {
      version: 1 as const, repository: "fixture/repo", projectKey: "fixture",
      issues: {
        issue: {
          status: "failed" as const, failures: 1, failedAttemptIds: ["attempt"],
          branch: null, pullRequestUrl: null, lastError: "failure password=fixture-sensitive-value",
        },
      },
    };
    await writeIssueProcessingState(dir, state);
    const saved = await readIssueProcessingState(dir, state.repository, state.projectKey);
    assert.match(saved.issues.issue?.lastError ?? "", /failure/);
    assert.equal((saved.issues.issue?.lastError ?? "").includes("fixture-sensitive-value"), false);
    const disk = await readFile(join(dir, "issue-processing.json"), "utf8");
    assert.equal(disk.includes("fixture-sensitive-value"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("short secret environment values are redacted without breaking JSON", () => {
  const previous = process.env.NIGHTSHIFT_TEST_PASSWORD;
  process.env.NIGHTSHIFT_TEST_PASSWORD = "q!7";
  try {
    const text = redactSecrets("diagnostic q!7");
    assert.equal(text.includes("q!7"), false);
    const json = redactSecrets(JSON.stringify({ message: "diagnostic q!7", status: 2 }));
    assert.deepEqual(JSON.parse(json), { message: "diagnostic [redacted]", status: 2 });
  } finally {
    if (previous === undefined) delete process.env.NIGHTSHIFT_TEST_PASSWORD;
    else process.env.NIGHTSHIFT_TEST_PASSWORD = previous;
  }
});
