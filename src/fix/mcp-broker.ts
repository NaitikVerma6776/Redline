import { createHash, randomUUID } from "node:crypto";
import { open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "../log.js";

export const NIGHTSHIFT_MCP_SERVER = "nightshift_broker";
export const NIGHTSHIFT_MCP_ROUTE = "mcp__nightshift_broker__*";
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_RECEIPT_BYTES = 8 * 1024 * 1024;

export interface BrokerIdentity {
  readonly workflowId: string;
  readonly issueKey: string;
  readonly worktreePath: string;
  readonly attemptId: string;
  readonly baseSha: string;
  readonly repoPath: string;
  readonly sessionId: string;
}

export interface BrokerReceipt {
  readonly sequence: number;
  readonly invocationId: string;
  readonly identity: BrokerIdentity;
  readonly operation: "read_file" | "write_file" | "unknown";
  readonly path: string;
  readonly status: "success" | "denied" | "failed";
  readonly beforeSha256: string | null;
  readonly afterSha256: string | null;
  readonly previousReceiptSha256: string | null;
  readonly receiptSha256: string;
}

export interface BrokerReceiptSummary {
  readonly identity: BrokerIdentity;
  readonly receipts: readonly BrokerReceipt[];
  readonly receiptSha256: string | null;
  readonly integrity: "valid" | "invalid";
}

export interface BrokerContext {
  readonly root: string;
  readonly receiptPath: string;
  readonly identity: BrokerIdentity;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalReceipt(receipt: Omit<BrokerReceipt, "receiptSha256">): string {
  return JSON.stringify(receipt);
}

function blockedPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/").toLowerCase();
  return normalized.split("/").some((part) =>
    part === ".git" || part === "node_modules" || part === ".tirion" || part.startsWith(".env") ||
    part.includes("credential") || part.includes("secret") || part.includes("token") ||
    part === "tirion-settings.toml" || part === ".ssh" || part === ".aws" || part === ".npmrc" ||
    part === ".netrc" || part === ".pypirc" || /^(?:id_(?:rsa|ed25519)|[^/]+\.(?:pem|p12|pfx|key))$/i.test(part) ||
    part === "package.json" || part === "package-lock.json" ||
    part === "pnpm-lock.yaml" || part === "yarn.lock" || part.endsWith(".lock")) ||
    /(^|\/)(\.github|tests|src\/(fix|adapters|propose|workflow|scan)|src\/(config|log|paths|cli|security|validation|auth|credentials|safety|sanitizer)\.ts)(\/|$)/.test(normalized);
}

export async function resolveBrokerPath(rootPath: string, supplied: unknown): Promise<{ relativePath: string; absolutePath: string }> {
  if (typeof supplied !== "string" || !supplied.trim() || supplied.includes("\0")) {
    throw new Error("Broker path is invalid.");
  }
  const portable = supplied.replace(/\\/g, "/");
  if (isAbsolute(supplied) || /^[a-z]:/i.test(supplied) || portable.split("/").some((part) => part === ".." || part === "")) {
    throw new Error("Broker path is outside the worktree.");
  }
  const relativePath = portable.replace(/^\.\//, "");
  if (!relativePath || blockedPath(relativePath)) throw new Error("Broker path is restricted.");
  const root = await realpath(rootPath);
  const absolutePath = resolve(root, relativePath.split("/").join(sep));
  const offset = relative(root, absolutePath);
  if (!offset || offset.startsWith("..") || isAbsolute(offset)) throw new Error("Broker path is outside the worktree.");
  try {
    const actual = await realpath(absolutePath);
    const actualOffset = relative(root, actual);
    if (!actualOffset || actualOffset.startsWith("..") || isAbsolute(actualOffset)) throw new Error("Broker path resolves outside the worktree.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = await realpath(dirname(absolutePath));
    const parentOffset = relative(root, parent);
    if (parentOffset.startsWith("..") || isAbsolute(parentOffset)) throw new Error("Broker path resolves outside the worktree.");
  }
  return { relativePath, absolutePath };
}

async function appendReceipt(context: BrokerContext, previous: string | null, sequence: number,
  details: Omit<BrokerReceipt, "sequence" | "invocationId" | "identity" | "previousReceiptSha256" | "receiptSha256">): Promise<BrokerReceipt> {
  const base = { ...details, sequence, invocationId: randomUUID(), identity: context.identity, previousReceiptSha256: previous };
  const receipt: BrokerReceipt = { ...base, receiptSha256: sha256(canonicalReceipt(base)) };
  const handle = await open(context.receiptPath, "a", 0o600);
  try { await handle.writeFile(JSON.stringify(receipt) + "\n", "utf8"); await handle.sync(); }
  finally { await handle.close(); }
  return receipt;
}

async function previousReceipt(context: BrokerContext): Promise<{ sequence: number; hash: string | null }> {
  try {
    const text = await readFile(context.receiptPath, "utf8");
    if (Buffer.byteLength(text) > MAX_RECEIPT_BYTES) throw new Error("Broker receipt file exceeded its limit.");
    const lines = text.split(/\r?\n/).filter(Boolean);
    if (!lines.length) return { sequence: 0, hash: null };
    const last = JSON.parse(lines[lines.length - 1] ?? "") as Partial<BrokerReceipt>;
    if (!Number.isSafeInteger(last.sequence) || typeof last.receiptSha256 !== "string") throw new Error("Broker receipt chain is malformed.");
    return { sequence: last.sequence as number, hash: last.receiptSha256 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { sequence: 0, hash: null };
    throw error;
  }
}

export async function executeBrokerTool(context: BrokerContext, name: string, input: unknown): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  const args = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const previous = await previousReceipt(context);
  let path = typeof args.path === "string" ? args.path : "";
  let beforeSha256: string | null = null;
  let afterSha256: string | null = null;
  let status: BrokerReceipt["status"] = "failed";
  try {
    if (name !== "read_file" && name !== "write_file") throw new Error("Broker operation is not allowed.");
    const target = await resolveBrokerPath(context.root, path);
    path = target.relativePath;
    if (name === "read_file") {
      const info = await stat(target.absolutePath);
      if (!info.isFile() || info.nlink !== 1 || info.size > MAX_FILE_BYTES) throw new Error("Broker read target is not a bounded regular file.");
      const contents = await readFile(target.absolutePath);
      beforeSha256 = sha256(contents);
      status = "success";
      await appendReceipt(context, previous.hash, previous.sequence + 1, { operation: "read_file", path, status, beforeSha256, afterSha256: beforeSha256 });
      return { content: [{ type: "text", text: redactSecrets(contents.toString("utf8")) }] };
    }
    if (name !== "write_file") throw new Error("Broker operation is not allowed.");
    if (typeof args.content !== "string" || Buffer.byteLength(args.content) > MAX_FILE_BYTES) throw new Error("Broker write content is invalid or too large.");
    try {
      const existing = await readFile(target.absolutePath);
      if (existing.length > MAX_FILE_BYTES) throw new Error("Broker write target is too large.");
      beforeSha256 = sha256(existing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const temporary = join(dirname(target.absolutePath), `.nightshift-${randomUUID()}.tmp`);
    try {
      const handle = await open(temporary, "wx", 0o600);
      try { await handle.writeFile(args.content, "utf8"); await handle.sync(); }
      finally { await handle.close(); }
      await rename(temporary, target.absolutePath);
    } finally { await rm(temporary, { force: true }).catch(() => undefined); }
    afterSha256 = sha256(args.content);
    status = "success";
    await appendReceipt(context, previous.hash, previous.sequence + 1, { operation: "write_file", path, status, beforeSha256, afterSha256 });
    return { content: [{ type: "text", text: JSON.stringify({ written: path, sha256: afterSha256 }) }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    status = /restricted|outside the worktree|resolves outside|not allowed/i.test(message) ? "denied" : "failed";
    const operation: BrokerReceipt["operation"] = name === "read_file" || name === "write_file" ? name : "unknown";
    await appendReceipt(context, previous.hash, previous.sequence + 1, { operation, path, status, beforeSha256, afterSha256 }).catch(() => undefined);
    throw new Error(redactSecrets(error instanceof Error ? error.message : "Broker operation failed."));
  }
}

export function verifyBrokerReceipts(raw: string, expected: BrokerIdentity): BrokerReceiptSummary {
  try {
    if (Buffer.byteLength(raw) > MAX_RECEIPT_BYTES) throw new Error("oversized");
    const receipts = raw.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as BrokerReceipt);
    let previous: string | null = null;
    const ids = new Set<string>();
    receipts.forEach((receipt, index) => {
      const { receiptSha256, ...base } = receipt;
      if (receipt.sequence !== index + 1 || receipt.previousReceiptSha256 !== previous ||
        receiptSha256 !== sha256(canonicalReceipt(base)) || receipt.identity.sessionId !== expected.sessionId ||
        JSON.stringify(receipt.identity) !== JSON.stringify(expected) || !receipt.invocationId || ids.has(receipt.invocationId) ||
        !["read_file", "write_file", "unknown"].includes(receipt.operation) || !["success", "denied", "failed"].includes(receipt.status)) {
        throw new Error("invalid");
      }
      ids.add(receipt.invocationId);
      previous = receiptSha256;
    });
    return { identity: expected, receipts, receiptSha256: previous, integrity: "valid" };
  } catch {
    return { identity: expected, receipts: [], receiptSha256: null, integrity: "invalid" };
  }
}

const tools = [
  { name: "read_file", description: "Read one permitted file inside the isolated Nightshift worktree. Credentials and protected paths are denied.", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false } },
  { name: "write_file", description: "Write one complete file inside the isolated Nightshift worktree. Protected paths and files outside the worktree are denied.", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"], additionalProperties: false } },
];

export async function serveMcpStdio(context: BrokerContext, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  let pending = "";
  for await (const chunk of input) {
    pending += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    if (pending.length > 2 * 1024 * 1024) throw new Error("MCP request exceeded its size limit.");
    let newline: number;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline).trim(); pending = pending.slice(newline + 1);
      if (!line) continue;
      let request: Record<string, unknown>;
      try { request = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      if (!Object.hasOwn(request, "id")) continue;
      const id = request.id;
      let result: unknown;
      let error: unknown;
      try {
        if (request.method === "initialize") result = { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: NIGHTSHIFT_MCP_SERVER, version: "1.0.0" } };
        else if (request.method === "tools/list") result = { tools };
        else if (request.method === "tools/call") {
          const params = request.params && typeof request.params === "object" ? request.params as Record<string, unknown> : {};
          const call = await executeBrokerTool(context, String(params.name ?? ""), params.arguments);
          result = call;
        } else if (request.method === "ping") result = {};
        else error = { code: -32601, message: "Method not found" };
      } catch (failure) { result = { isError: true, content: [{ type: "text", text: redactSecrets(failure instanceof Error ? failure.message : "Broker call failed.") }] }; }
      const response = error ? { jsonrpc: "2.0", id, error } : { jsonrpc: "2.0", id, result };
      output.write(JSON.stringify(response) + "\n");
    }
  }
}

async function main(): Promise<void> {
  const root = process.env.NIGHTSHIFT_BROKER_ROOT;
  const receiptPath = process.env.NIGHTSHIFT_BROKER_RECEIPT;
  const identityText = process.env.NIGHTSHIFT_BROKER_IDENTITY;
  if (!root || !receiptPath || !identityText) throw new Error("Nightshift broker launch context is incomplete.");
  const identity = JSON.parse(Buffer.from(identityText, "base64url").toString("utf8")) as BrokerIdentity;
  if (await realpath(root) !== await realpath(identity.worktreePath)) throw new Error("Nightshift broker worktree identity mismatch.");
  await serveMcpStdio({ root, receiptPath, identity });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error: unknown) => { process.stderr.write(redactSecrets(error instanceof Error ? error.message : "Nightshift broker failed.") + "\n"); process.exitCode = 1; });
}
