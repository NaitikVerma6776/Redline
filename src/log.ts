import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

export interface RunLogEvent {
  readonly event: string;
  readonly [key: string]: unknown;
}

const sensitiveName = /(?:authorization|proxyauthorization|cookie|setcookie|password|passwd|passphrase|pwd|secret|token|jwt|apikey|accesskey|privatekey|storekey|credentials?|databaseurl|dburl|connectionstring|connectionurl|databaseuri|dburi|databaseconnection|dbconnection|redisurl|mongodburi|mongo(?:db)?url|postgres(?:ql)?url|mysqlurl)$/i;
function sensitiveField(name: string): boolean {
  return sensitiveName.test(name.replace(/[^a-z0-9]/gi, ""));
}

// Best effort. Structured callers must redact values before serializing.
export function redactText(value: string): string {
  const trimmed = value.trimStart();
  if (/^(?:\{|\[\s*(?:\{|\[|"))/.test(trimmed)) {
    try {
      return JSON.stringify(redactJsonValue(JSON.parse(value) as unknown));
    } catch {
      return "[Malformed structured output omitted]";
    }
  }
  // Embedded JSON may be truncated or escaped. Avoid partial field filtering.
  const embedded = /\{\s*\\?["']/.exec(value);
  if (embedded && embedded.index > 0) {
    return redactText(value.slice(0, embedded.index)).trimEnd() + " [Structured diagnostic omitted]";
  }
  if (/\b(?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|mssql|sqlserver|amqps?):(?:\\\/){2}/i.test(value)) {
    return "[Escaped connection output omitted]";
  }
  // Dialect and query parameters can carry credentials even without userinfo.
  let text = value.replace(/\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|mssql|sqlserver|oracle|amqps?|redshift)(?:\+[a-z0-9_.-]+)?:\/\/[^\s"'<>\\]+/gi, "[redacted connection URI]");
  const secrets = Object.entries(process.env)
    .filter(([name, secret]) => Boolean(secret) && sensitiveField(name))
    .map(([, secret]) => secret as string)
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    text = text.split("[redacted]").map(part => part.split(secret).join("[redacted]")).join("[redacted]");
  }
  return text
    .replace(/(\b[a-z0-9_-]*(?:password|passwd|passphrase|pwd|secret|token|jwt|api[_-]?key|private[_-]?key)\s*:\s*[|>]\s*\r?\n)(?:[ \t]+[^\r\n]*(?:\r?\n|$))+/gi, "$1[redacted]\n")
    .replace(/(\\["'](?:[a-z0-9_-]*(?:password|passwd|passphrase|pwd|secret|token|jwt|api[_-]?key|private[_-]?key))\\["']\s*:\s*)[^\r\n]*/gi, "$1[redacted]")
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?(?:-----|[-\r\n]|$)[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gi, "[redacted private key]")
    .replace(/(\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*)[^\r\n]*/gi, "$1[redacted]")
    .replace(/((?:["']?)(?:[a-z0-9_-]*(?:authorization|proxy[_-]?authorization|cookie|set[_-]?cookie|token|jwt|password|passwd|passphrase|pwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|(?:database|db|redis|mongodb|mongo|postgres(?:ql)?|mysql)[_-]?(?:url|uri|connection)|(?:[a-z0-9_-]*[_-])?connection[_-]?string))(?:["']?)\s*[:=]\s*)(["'])(?:\\[\s\S]|(?!\2)[^\\])*?(?:\2|$)/gi, "$1$2[redacted]$2")
    .replace(/(\bjwt\s*[:=]\s*)(?:(?:Bearer|Basic|Token)\s+)?(?!\[redacted\])[^\s,;"'\}\]]+/gi, "$1[redacted]")
    .replace(/(\b[a-z0-9_-]*(?:authorization|proxy[_-]?authorization|cookie|set[_-]?cookie|token|jwt|password|passwd|passphrase|pwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|(?:database|db|redis|mongodb|mongo|postgres(?:ql)?|mysql)[_-]?(?:url|uri|connection)|(?:[a-z0-9_-]*[_-])?connection[_-]?string)\s*[:=]\s*)(?:(?:Bearer|Basic|Token)\s+)?(?!\[redacted\])[^\s,;"'\\}\]]+[^\r\n]*/gi, "$1[redacted]")
    .replace(/\b(?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|mssql|sqlserver|amqps?|amqp|redshift|oracle):\/\/[^\s"'<>\\]*@[^\s"'<>\\]*/gi, "[redacted connection URI]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{12,}|sqp_[A-Za-z0-9]{8,}|AKIA[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{15,})/g, "[redacted]");
}

export function redactJsonValue(value: unknown): unknown {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redactJsonValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [redactText(key), sensitiveField(key) && item !== null ? "[redacted]" : redactJsonValue(item)]));
  }
  return value;
}

export function redactSerializedJson(raw: string, space?: number): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    return JSON.stringify(redactJsonValue(parsed), null, space);
  } catch {
    return JSON.stringify({ redacted: true, reason: "Malformed JSON omitted" }, null, space);
  }
}

export function serializeRedactedJson(value: unknown, space = 2): string {
  // Normalize to JSON first, so custom serializers cannot bypass field filtering.
  try {
    const raw = JSON.stringify(value);
    if (typeof raw !== "string") throw new Error("Not JSON");
    return redactSerializedJson(raw, space);
  } catch {
    return JSON.stringify({ redacted: true, reason: "Unserializable value omitted" }, null, space);
  }
}

// Recovery-critical data must remain byte-equivalent after JSON normalization.
// Refuse the write if filtering would change it instead of silently losing state.
export function serializePrivateState(value: unknown): string {
  const raw = JSON.stringify(value);
  if (typeof raw !== "string" || redactSerializedJson(raw) !== raw) {
    throw new Error("Private recovery state contains potentially sensitive material; write refused.");
  }
  return raw;
}

export function redactSecrets(value: string): string {
  const trimmed = value.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(value);
      return JSON.stringify(redactJsonValue(parsed));
    } catch {
      return "[Malformed structured output omitted]";
    }
  }
  return redactText(value);
}

export async function appendRunLog(filePath: string, event: RunLogEvent): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const line = serializeRedactedJson({ timestamp: new Date().toISOString(), ...event }, 0);
  await appendFile(filePath, line + "\n", { encoding: "utf8", mode: 0o600 });
}
