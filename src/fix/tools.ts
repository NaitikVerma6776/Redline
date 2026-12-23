import { posix, win32 } from "node:path";
import { redactText } from "../log.js";

export interface TirionToolEvent {
  readonly type: string;
  readonly name: string;
  readonly status: string | null;
  readonly callId: string | null;
  readonly paths: readonly string[];
  readonly resultSummary: string | null;
}

export interface TirionExecutionEvidence {
  readonly toolCalls: number;
  readonly readCalls: number;
  readonly editCalls: number;
  readonly events: readonly TirionToolEvent[];
  readonly investigatedBeforeEdit: boolean;
}

const READ_TOOLS = new Set(["read_slice", "read_file", "list_dir", "grep", "search"]);
const EDIT_TOOLS = new Set(["apply_patch", "write_file", "edit_file", "search_replace"]);
const STATUSES = new Set(["success", "completed", "succeeded", "ok", "error", "failed", "denied", "cancelled", "canceled", "started", "running"]);
const MAX_EVENTS = 4096;
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function safePath(value: unknown, workspaceRoot?: string): string | null {
  if (typeof value !== "string" || !value.length || value.length > 512 ||
      /[\x00-\x1f\x7f]/.test(value) || redactText(value) !== value ||
      value.split(/[\\/]/).includes("..")) return null;
  let normalized = value.replace(/\\/g, "/");
  const windowsAbsolute = /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//");
  if (windowsAbsolute || normalized.startsWith("/")) {
    if (!workspaceRoot) return null;
    const paths = windowsAbsolute ? win32 : posix;
    if (!paths.isAbsolute(workspaceRoot)) return null;
    normalized = paths.relative(workspaceRoot, normalized).replace(/\\/g, "/");
  }
  if (!normalized || normalized.includes(":") || normalized.startsWith("/") ||
      normalized.split("/").includes("..")) return null;
  normalized = posix.normalize(normalized);
  return normalized === "." ? null : normalized;
}

function collectPaths(value: unknown, into: Set<string>, depth = 0, workspaceRoot?: string): void {
  if (depth > 6 || into.size >= 32) return;
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 128)) collectPaths(item, into, depth + 1, workspaceRoot);
    return;
  }
  const obj = record(value);
  if (!obj) return;
  const path = safePath(obj.path, workspaceRoot);
  if (path) into.add(path);
  // Only traverse documented containers, never arbitrary subprocess properties.
  for (const key of ["requests", "operations", "results", "files"]) {
    if (obj[key] !== undefined) collectPaths(obj[key], into, depth + 1, workspaceRoot);
  }
}

export function validateToolEvent(value: unknown): TirionToolEvent | null {
  const obj = record(value);
  if (!obj || (obj.type !== "tool_call_started" && obj.type !== "tool_call_completed") ||
      typeof obj.name !== "string" || (!READ_TOOLS.has(obj.name) && !EDIT_TOOLS.has(obj.name)) ||
      !(obj.status === null || (typeof obj.status === "string" && obj.status.length <= 32 && STATUSES.has(obj.status.toLowerCase()))) ||
      !(typeof obj.callId === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(obj.callId) && redactText(obj.callId) === obj.callId) ||
      !Array.isArray(obj.paths) || obj.paths.length > 32) return null;
  const paths = obj.paths.map(path => safePath(path));
  if (paths.some(path => path === null)) return null;
  return { type: obj.type, name: obj.name, status: obj.status, callId: obj.callId,
    paths: paths as string[], resultSummary: null };
}

export function parseTirionJsonl(raw: string, workspaceRoot?: string): TirionToolEvent[] {
  const events: TirionToolEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (events.length >= MAX_EVENTS || line.length > 1_000_000) throw new Error("Tirion event output exceeded its limit.");
    if (!line.trimStart().startsWith("{")) continue;
    try {
      const parsed = record(JSON.parse(line));
      const data = record(parsed?.data);
      if (!parsed || (parsed.type !== "tool_call_started" && parsed.type !== "tool_call_completed")) continue;
      if (!data) throw new Error("Invalid Tirion tool event data.");
      const paths = new Set<string>();
      collectPaths(data.arguments, paths, 0, workspaceRoot);
      collectPaths(data.content, paths, 0, workspaceRoot);
      const event = validateToolEvent({ type: parsed.type, name: data.tool_name ?? data.name,
        status: data.status ?? null, callId: data.call_id ?? null, paths: [...paths] });
      if (parsed.type === "tool_call_started" || parsed.type === "tool_call_completed") {
        if (!event) throw new Error("Invalid Tirion tool event.");
        events.push(event);
      }
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
  }
  return events;
}

function successful(event: TirionToolEvent): boolean {
  return event.type === "tool_call_completed" && event.status !== null &&
    ["success", "completed", "succeeded", "ok"].includes(event.status.toLowerCase());
}

export function summarizeToolEvidence(events: readonly TirionToolEvent[]): TirionExecutionEvidence {
  if (events.length > MAX_EVENTS) throw new Error("Too many tool events.");
  const validated = events.map(validateToolEvent);
  if (validated.some(event => event === null)) throw new Error("Invalid tool event.");
  const safe = validated as TirionToolEvent[];
  const started = new Map<string, TirionToolEvent>();
  const finished = new Set<string>();
  const completed: TirionToolEvent[] = [];
  let investigated = false;
  let editBeforeRead = false;
  for (const event of safe) {
    const id = event.callId!;
    if (event.type === "tool_call_started") {
      if (started.has(id) || finished.has(id) ||
          (event.status !== null && !["started", "running"].includes(event.status.toLowerCase()))) {
        throw new Error("Duplicate or invalid tool start.");
      }
      if (EDIT_TOOLS.has(event.name) && !investigated) editBeforeRead = true;
      started.set(id, event);
    } else {
      const start = started.get(id);
      if (!start || start.name !== event.name || event.status === null ||
          ["started", "running"].includes(event.status.toLowerCase())) {
        throw new Error("Orphan, duplicate, or mismatched tool completion.");
      }
      started.delete(id);
      finished.add(id);
      completed.push(event);
      if (successful(event) && READ_TOOLS.has(event.name) &&
          start.paths.some(path => event.paths.includes(path))) investigated = true;
    }
  }
  const readCalls = completed.filter(event => successful(event) && READ_TOOLS.has(event.name)).length;
  const editCalls = completed.filter(event => successful(event) && EDIT_TOOLS.has(event.name)).length;
  return { toolCalls: completed.length, readCalls, editCalls, events: safe,
    investigatedBeforeEdit: investigated && !editBeforeRead };
}

// Tool events are claims from the subprocess. Corroborate edit paths against
// independently collected worktree changes before accepting a fix.
export function assertToolChangesMatch(evidence: TirionExecutionEvidence, changedFiles: readonly string[]): void {
  summarizeToolEvidence(evidence.events);
  const changed = new Set(changedFiles.map(normalizePath));
  const starts = new Map(evidence.events.filter(e => e.type === "tool_call_started").map(e => [e.callId, e]));
  const claimed = new Set<string>();
  for (const event of evidence.events) {
    if (!successful(event) || !EDIT_TOOLS.has(event.name)) continue;
    const start = starts.get(event.callId);
    if (!start || start.paths.length === 0) throw new Error("Edit has no declared target.");
    for (const path of [...start.paths, ...event.paths]) {
      const normalized = normalizePath(path);
      if (!changed.has(normalized)) throw new Error("Tool edit path does not match the worktree diff.");
      claimed.add(normalized);
    }
  }
  if ([...changed].some(path => !claimed.has(path))) {
    throw new Error("Worktree changes are not accounted for by completed edits.");
  }
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function assertGenuineFixEvidence(
  evidence: TirionExecutionEvidence,
  resultToolCalls: number,
  maxToolCalls: number,
  issueFile?: string | null,
): void {
  const checked = summarizeToolEvidence(evidence.events);
  if (checked.toolCalls !== evidence.toolCalls || checked.readCalls !== evidence.readCalls ||
      checked.editCalls !== evidence.editCalls || checked.investigatedBeforeEdit !== evidence.investigatedBeforeEdit) {
    throw new Error("Tirion tool evidence is inconsistent.");
  }
  if (!Number.isSafeInteger(resultToolCalls) || resultToolCalls !== evidence.toolCalls || resultToolCalls < 1) {
    throw new Error("Tirion produced no genuine tool calls.");
  }
  if (evidence.toolCalls > maxToolCalls || resultToolCalls > maxToolCalls) {
    throw new Error(`Tirion exceeded the maximum of ${maxToolCalls} tool calls.`);
  }
  if (evidence.readCalls < 1) {
    throw new Error("Tirion did not investigate by reading files with a tool call.");
  }
  if (!evidence.investigatedBeforeEdit) {
    throw new Error("Tirion edited files before investigating.");
  }
  if (evidence.editCalls < 1) {
    throw new Error("Tirion did not edit files with a tool call.");
  }
  if (issueFile) {
    const wanted = normalizePath(issueFile);
    const readIssueFile = evidence.events.some((event, index) =>
      successful(event) && READ_TOOLS.has(event.name) &&
      evidence.events.slice(0, index).some(start => start.type === "tool_call_started" &&
        start.callId === event.callId && start.paths.some(path => normalizePath(path) === wanted) &&
        event.paths.some(path => normalizePath(path) === wanted)));
    if (!readIssueFile) {
      throw new Error("Tirion did not read the issue file with a tool call.");
    }
  }
  requireTrustedToolProvenance();
}

// Current CLI events are subprocess claims, not independently observed execution.
export function requireTrustedToolProvenance(): void {
  throw new Error("Trusted tool execution provenance is unavailable; subprocess-reported tool events cannot authorize an autonomous fix.");
}
