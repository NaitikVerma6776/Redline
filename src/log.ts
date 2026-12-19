import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

const SECRET_ENV_NAMES = [
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "SONAR_TOKEN",
  "SONARQUBE_TOKEN",
  "OMEGA_STORE_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
] as const;

export interface RunLogEvent {
  readonly event: string;
  readonly [key: string]: unknown;
}

export function redactSecrets(value: string): string {
  let redacted = value;
  for (const name of SECRET_ENV_NAMES) {
    const secret = process.env[name];
    if (secret && secret.length >= 8) {
      redacted = redacted.split(secret).join("[redacted]");
    }
  }
  return redacted
    .replace(/gh[pousr]_[A-Za-z0-9_]{8,}/g, "[redacted]")
    .replace(/github_pat_[A-Za-z0-9_]{8,}/g, "[redacted]")
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[redacted]")
    .replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/sqp_[A-Za-z0-9]{8,}/g, "[redacted]");
}

export async function appendRunLog(filePath: string, event: RunLogEvent): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const line = redactSecrets(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      ...event,
    }),
  );
  await appendFile(filePath, `${line}\n`, "utf8");
}
