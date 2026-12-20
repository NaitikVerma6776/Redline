import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beginProcessTracking, type ProcessCleanupResult, type TrackedProcess } from "../adapters/process-tree.js";
import { tirionEnv } from "../adapters/tirion.js";
import { redactSecrets } from "../log.js";
import { parseTirionJsonl, summarizeToolEvidence, type TirionExecutionEvidence } from "./tools.js";

export const DEFAULT_TIRION_TIMEOUT_SECONDS = 900;
export const TIRION_PARENT_TIMEOUT_GRACE_SECONDS = 15;

export interface TirionFixRequest {
  readonly executable: string;
  readonly worktreePath: string;
  readonly prompt: string;
  readonly evidenceDir: string;
  readonly timeoutSeconds: number;
  readonly provider: string;
  readonly model: string;
}

export interface TirionFixResult {
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly resultToolCalls: number;
  readonly finalText: string;
  readonly evidence: TirionExecutionEvidence;
  readonly stdoutPath: string;
  readonly resultPath: string;
  readonly error: string | null;
  readonly processId: number | null;
  readonly cleanupVerified: boolean;
  readonly trackedProcesses: readonly TrackedProcess[];
}

export function extractTirionError(resultText: string | null, stderr: string): string | null {
  if (resultText) {
    try {
      const result = JSON.parse(resultText) as { error?: unknown };
      if (typeof result.error === "string" && result.error.trim()) {
        return redactSecrets(result.error.trim());
      }
    } catch {
      // Fall through to stderr when the result file is missing or malformed.
    }
  }
  const errorLine = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /^error:\s+/i.test(line));
  if (errorLine) {
    return redactSecrets(errorLine.replace(/^error:\s+/i, "").trim());
  }
  const trimmed = stderr.trim();
  return trimmed ? redactSecrets(trimmed.slice(0, 2000)) : null;
}

export type TirionFixRunner = (request: TirionFixRequest) => Promise<TirionFixResult>;

export function tirionBuildArgs(request: TirionFixRequest, resultPath: string): string[] {
  return [
    "--build-provider-profile",
    request.provider,
    "--build-base-model",
    request.model,
    "--prompt",
    request.prompt,
    "--cd",
    request.worktreePath,
    "--timeout",
    String(request.timeoutSeconds),
    "--format",
    "jsonl",
    "--result-file",
    resultPath,
    "--prompt-permission-mode",
    "fail-on-ask",
    "--mode",
    "build",
    "--access",
    "workspace",
    "--verbose",
  ];
}

export const runRealTirionFix: TirionFixRunner = async (request) => {
  await mkdir(request.evidenceDir, { recursive: true });
  const stdoutPath = join(request.evidenceDir, "tirion-stdout.jsonl");
  const stderrPath = join(request.evidenceDir, "tirion-stderr.txt");
  const resultPath = join(request.evidenceDir, "tirion-result.json");
  const args = tirionBuildArgs(request, resultPath);

  const outcome = await new Promise<{
    exitCode: number;
    timedOut: boolean;
    stdout: Buffer;
    stderr: Buffer;
    processId: number | null;
    cleanup: ProcessCleanupResult;
  }>((resolve, reject) => {
    void (async () => {
      const { spawn } = await import("node:child_process");
      const child = spawn(request.executable, args, {
        cwd: request.worktreePath,
        env: tirionEnv(),
        windowsHide: true,
        detached: process.platform !== "win32",
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let timedOut = false;
      let trackerReady = Promise.resolve();
      let tracker: Awaited<ReturnType<typeof beginProcessTracking>> | null = null;
      if (child.pid) {
        trackerReady = beginProcessTracking(child.pid).then((started) => {
          tracker = started;
        });
      }
      const finish = async (code: number | null) => {
        clearTimeout(timer);
        await trackerReady.catch(() => undefined);
        const cleanup = tracker
          ? await tracker.stopAndVerify()
          : {
              verified: false,
              remaining: [],
              tracked: [],
              reason: "Tirion started without a trackable process id.",
            };
        resolve({
          exitCode: code ?? 1,
          timedOut,
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr),
          processId: child.pid ?? null,
          cleanup,
        });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        void trackerReady
          .then(() => tracker?.stopAndVerify())
          .catch(() => undefined);
      }, (request.timeoutSeconds + TIRION_PARENT_TIMEOUT_GRACE_SECONDS) * 1000);
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.on("error", (error) => {
        clearTimeout(timer);
        void trackerReady
          .then(() => tracker?.stopAndVerify())
          .finally(() => reject(error));
      });
      child.on("close", (code) => {
        void finish(code);
      });
    })().catch(reject);
  });

  await writeFile(stdoutPath, outcome.stdout);
  await writeFile(stderrPath, redactSecrets(outcome.stderr.toString("utf8")), "utf8");

  let resultToolCalls = 0;
  let finalText = "";
  let resultText: string | null = null;
  try {
    resultText = await readFile(resultPath, "utf8");
    const result = JSON.parse(resultText) as {
      tools?: { calls?: number };
      final_text?: string;
      error?: string;
    };
    resultToolCalls = result.tools?.calls ?? 0;
    finalText = result.final_text ?? "";
  } catch {
    resultToolCalls = 0;
  }

  const stderrText = outcome.stderr.toString("utf8");
  const timedOut =
    outcome.timedOut || outcome.exitCode === 143 || stderrText.includes("--timeout elapsed");
  const evidence = summarizeToolEvidence(parseTirionJsonl(outcome.stdout.toString("utf8")));
  return {
    exitCode: outcome.exitCode,
    timedOut,
    resultToolCalls,
    finalText,
    evidence,
    stdoutPath,
    resultPath,
    error: extractTirionError(resultText, redactSecrets(stderrText)),
    processId: outcome.processId,
    cleanupVerified: outcome.cleanup.verified,
    trackedProcesses: outcome.cleanup.tracked,
  };
};
