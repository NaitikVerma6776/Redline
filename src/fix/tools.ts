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

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function collectPaths(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectPaths(item, into);
    }
    return;
  }
  const record = asRecord(value);
  if (!record) {
    return;
  }
  if (typeof record.path === "string" && record.path.length > 0) {
    into.add(record.path.replace(/\\/g, "/"));
  }
  for (const nested of Object.values(record)) {
    if (nested && typeof nested === "object") {
      collectPaths(nested, into);
    }
  }
}

function summarizeResult(content: unknown): string | null {
  if (content === undefined) {
    return null;
  }
  const raw = typeof content === "string" ? content : JSON.stringify(content);
  return raw.length > 500 ? `${raw.slice(0, 500)}…` : raw;
}

export function parseTirionJsonl(raw: string): TirionToolEvent[] {
  const events: TirionToolEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed) as {
        type?: string;
        data?: {
          name?: string;
          tool_name?: string;
          status?: string;
          call_id?: string;
          arguments?: unknown;
          content?: unknown;
        };
      };
      if (parsed.type !== "tool_call_started" && parsed.type !== "tool_call_completed") {
        continue;
      }
      const paths = new Set<string>();
      collectPaths(parsed.data?.arguments, paths);
      collectPaths(parsed.data?.content, paths);
      events.push({
        type: parsed.type,
        name: parsed.data?.tool_name ?? parsed.data?.name ?? "",
        status: parsed.data?.status ?? null,
        callId: parsed.data?.call_id ?? null,
        paths: [...paths],
        resultSummary: parsed.type === "tool_call_completed" ? summarizeResult(parsed.data?.content) : null,
      });
    } catch {
      // Ignore non-JSON log lines.
    }
  }
  return events;
}

export function summarizeToolEvidence(events: readonly TirionToolEvent[]): TirionExecutionEvidence {
  const completed = events.filter((event) => event.type === "tool_call_completed");
  const readCalls = completed.filter((event) => READ_TOOLS.has(event.name)).length;
  const editCalls = completed.filter((event) => EDIT_TOOLS.has(event.name)).length;
  const firstEdit = events.findIndex(
    (event) => event.type === "tool_call_started" && EDIT_TOOLS.has(event.name),
  );
  const firstRead = events.findIndex(
    (event) => event.type === "tool_call_started" && READ_TOOLS.has(event.name),
  );
  return {
    toolCalls: completed.length,
    readCalls,
    editCalls,
    events,
    investigatedBeforeEdit: firstRead !== -1 && (firstEdit === -1 || firstRead < firstEdit),
  };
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
  if (resultToolCalls < 1 || evidence.toolCalls < 1) {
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
    const readIssueFile = evidence.events.some(
      (event) =>
        event.type === "tool_call_completed" &&
        READ_TOOLS.has(event.name) &&
        event.paths.some((path) => normalizePath(path) === wanted || normalizePath(path).endsWith(`/${wanted}`)),
    );
    if (!readIssueFile) {
      throw new Error("Tirion did not read the issue file with a tool call.");
    }
  }
}
