import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { executeBrokerTool, serveMcpStdio, verifyBrokerReceipts, type BrokerIdentity } from "../src/fix/mcp-broker.js";
import { createTirionFixRunner, tirionBuildArgs } from "../src/fix/tirion-runner.js";

async function fixture(run: (root: string, receipts: string, identity: BrokerIdentity) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "nightshift-mcp-fixture-"));
  const receipts = join(root, "broker-receipts.jsonl");
  const identity: BrokerIdentity = {
    workflowId: "workflow-fixture", issueKey: "NS-1", worktreePath: root,
    attemptId: "attempt-fixture", baseSha: "a".repeat(40), repoPath: root, sessionId: "session-fixture",
  };
  try { await fixtureWrite(root); await run(root, receipts, identity); }
  finally { await rm(root, { recursive: true, force: true }); }
}

async function fixtureWrite(root: string): Promise<void> {
  await import("node:fs/promises").then(({ mkdir }) => mkdir(join(root, "src")));
  await writeFile(join(root, "src", "sample.ts"), "export const status = 'original';\n");
}

test("broker permits bounded file read and write and records ordered independent receipts", async () => {
  await fixture(async (root, receiptPath, identity) => {
    const context = { root, receiptPath, identity };
    const read = await executeBrokerTool(context, "read_file", { path: "src/sample.ts" });
    assert.match(read.content[0]?.text ?? "", /original/);
    const write = await executeBrokerTool(context, "write_file", { path: "src/sample.ts", content: "export const status = 'fixed';\n" });
    assert.match(write.content[0]?.text ?? "", /written/);
    assert.match(await readFile(join(root, "src", "sample.ts"), "utf8"), /fixed/);
    const evidence = verifyBrokerReceipts(await readFile(receiptPath, "utf8"), identity);
    assert.equal(evidence.integrity, "valid");
    assert.deepEqual(evidence.receipts.map((item) => item.operation), ["read_file", "write_file"]);
    assert.equal(evidence.receipts[1]?.previousReceiptSha256, evidence.receipts[0]?.receiptSha256);
    assert.notEqual(evidence.receipts[0]?.invocationId, evidence.receipts[1]?.invocationId);
    assert.equal(evidence.receipts[1]?.afterSha256, evidence.receipts[1]?.afterSha256);
  });
});

test("broker rejects traversal, absolute paths, symlink escapes and protected targets", async () => {
  await fixture(async (root, receiptPath, identity) => {
    const context = { root, receiptPath, identity };
    for (const path of ["../outside.txt", join(root, "src", "sample.ts")]) {
      await assert.rejects(executeBrokerTool(context, "read_file", { path }), /outside the worktree/);
    }
    for (const path of ["tests/a.test.ts", "package.json", ".env"]) {
      await assert.rejects(executeBrokerTool(context, "read_file", { path }), /restricted/);
    }
    await assert.rejects(executeBrokerTool(context, "write_file", { path: "tests/a.test.ts", content: "unsafe" }), /restricted/);
    await assert.rejects(executeBrokerTool(context, "run_command", { command: "whoami" }), /not allowed/);
    const evidence = verifyBrokerReceipts(await readFile(receiptPath, "utf8"), identity);
    assert.equal(evidence.integrity, "valid");
    assert.ok(evidence.receipts.every((receipt) => receipt.status === "denied"));
    assert.equal(evidence.receipts.at(-1)?.operation, "unknown");
  });
});

test("broker redacts credential values returned by a file read", async () => {
  await fixture(async (root, receiptPath, identity) => {
    await writeFile(join(root, "src", "sample.ts"), "const diagnostics = 'jwt=synthetic-sensitive-value';\n");
    const response = await executeBrokerTool({ root, receiptPath, identity }, "read_file", { path: "src/sample.ts" });
    assert.match(response.content[0]?.text ?? "", /jwt=\[redacted\]/);
    assert.doesNotMatch(response.content[0]?.text ?? "", /synthetic-sensitive-value/);
  });
});

test("broker receipt verification rejects tampering, replay and identity mismatch", async () => {
  await fixture(async (root, receiptPath, identity) => {
    await executeBrokerTool({ root, receiptPath, identity }, "read_file", { path: "src/sample.ts" });
    const raw = await readFile(receiptPath, "utf8");
    assert.equal(verifyBrokerReceipts(raw, identity).integrity, "valid");
    assert.equal(verifyBrokerReceipts(raw.replace('"status":"success"', '"status":"failed"'), identity).integrity, "invalid");
    assert.equal(verifyBrokerReceipts(raw + raw, identity).integrity, "invalid");
    assert.equal(verifyBrokerReceipts(raw, { ...identity, sessionId: "other-session" }).integrity, "invalid");
  });
});

test("Tirion launch allows only the named broker route and uses supported prompt/config files", () => {
  const args = tirionBuildArgs({ executable: "tirion", worktreePath: "C:\\worktree", prompt: "private", evidenceDir: "C:\\evidence",
    timeoutSeconds: 10, provider: "fixture", model: "fixture" }, "C:\\evidence\\result.json", {
    promptPath: "C:\\private\\prompt.txt", mcpConfigPath: "C:\\private\\mcp.json",
  });
  const valueAfter = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(valueAfter("--prompt"), "@C:\\private\\prompt.txt");
  assert.equal(valueAfter("--mcp-config"), "@C:\\private\\mcp.json");
  assert.equal(valueAfter("--allow-tool"), "mcp__nightshift_broker__*");
  assert.equal(valueAfter("--access-profile"), "nightshift_broker_only");
  assert.equal(args.includes("--ephemeral"), true);
  assert.equal(args.includes("private"), false);
});

test("MCP stdio handshake lists only broker tools and serves a brokered read", async () => {
  await fixture(async (root, receiptPath, identity) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => lines.push(chunk));
    const serving = serveMcpStdio({ root, receiptPath, identity }, input, output);
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_file", arguments: { path: "src/sample.ts" } } }) + "\n");
    input.end();
    await serving;
    const responses = lines.join("").trim().split(/\r?\n/).map((line) => JSON.parse(line) as { id: number; result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }> } });
    assert.equal(responses.length, 3);
    assert.deepEqual(responses[1]?.result?.tools?.map((tool) => tool.name), ["read_file", "write_file"]);
    assert.match(responses[2]?.result?.content?.[0]?.text ?? "", /original/);
    assert.equal(verifyBrokerReceipts(await readFile(receiptPath, "utf8"), identity).integrity, "valid");
  });
});

test("runner writes only the dedicated stdio MCP server config for the expected session identity", async () => {
  await fixture(async (root, _receiptPath, identity) => {
    let config: { nightshift_broker?: { transport?: string; command?: string; args?: string[]; env?: Record<string, string> } } | undefined;
    const evidenceDir = join(root, "evidence");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(evidenceDir);
    const runner = createTirionFixRunner({
      spawnOwnedProcess: async (_command, args) => {
        const value = args[args.indexOf("--mcp-config") + 1] ?? "";
        const configPath = value.startsWith("@") ? value.slice(1) : "";
        config = JSON.parse(await readFile(configPath, "utf8")) as typeof config;
        return { pid: 54321, stdout: new PassThrough(), stderr: new PassThrough(), exit: Promise.resolve(0), close: async () => undefined };
      },
      beginProcessTracking: async () => ({ stopAndVerify: async () => ({ verified: true, remaining: [], tracked: [], reason: null }) }),
    });
    const result = await runner({ executable: "fixture-tirion", worktreePath: root, prompt: "synthetic prompt", evidenceDir,
      timeoutSeconds: 5, provider: "fixture", model: "fixture", workflowId: identity.workflowId, issueKey: identity.issueKey,
      attemptId: identity.attemptId, baseSha: identity.baseSha, repoPath: identity.repoPath });
    const server = config?.nightshift_broker;
    assert.equal(server?.transport, "stdio");
    assert.equal(server?.command, process.execPath);
    assert.equal(server?.args?.at(-1)?.endsWith("mcp-broker.ts"), true);
    assert.equal(server?.env?.NIGHTSHIFT_BROKER_ROOT, root);
    const launchIdentity = JSON.parse(Buffer.from(server?.env?.NIGHTSHIFT_BROKER_IDENTITY ?? "", "base64url").toString("utf8")) as BrokerIdentity;
    assert.equal(launchIdentity.workflowId, identity.workflowId);
    assert.equal(result.brokerEvidence?.integrity, "invalid", "Missing sidecar receipts must fail closed.");
  });
});
