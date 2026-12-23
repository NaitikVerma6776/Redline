import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawnOwnedProcess, type OwnedProcess } from "../adapters/owned-process.js";
import { BoundedOutput, readBoundedTextFile, STDOUT_LIMIT, STDERR_LIMIT } from "../adapters/bounded-output.js";
import {
  DEFAULT_CLEANUP_DEADLINE_MS,
  beginProcessTracking,
  cleanupOwnedProcesses,
  type ProcessCleanupResult,
  type ProcessTreeTracker,
  type TrackedProcess,
} from "../adapters/process-tree.js";
import { tirionEnv } from "../adapters/tirion.js";
import { removeTemporaryDirectory, withCleanup } from "../adapters/temporary-directory.js";
import { redactSecrets } from "../log.js";
import { parseTirionJsonl, summarizeToolEvidence, type TirionExecutionEvidence } from "./tools.js";
import { NIGHTSHIFT_MCP_ROUTE, verifyBrokerReceipts, type BrokerIdentity, type BrokerReceiptSummary } from "./mcp-broker.js";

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
  readonly workflowId?: string;
  readonly issueKey?: string;
  readonly attemptId?: string;
  readonly baseSha?: string;
  readonly repoPath?: string;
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
  readonly brokerEvidence?: BrokerReceiptSummary;
}

type TirionProcessTracker = Pick<ProcessTreeTracker, "stopAndVerify">;

export interface TirionFixRunnerDependencies {
  readonly spawnOwnedProcess?: typeof spawnOwnedProcess;
  readonly beginProcessTracking?: (pid: number) => Promise<TirionProcessTracker>;
  readonly cleanupOwnedProcesses?: typeof cleanupOwnedProcesses;
  readonly timeoutGraceMs?: number;
  readonly cleanupTimeoutMs?: number;
}

function waitWithin<T>(promise: Promise<T>, timeoutMs: number, operation: string): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      reject(new Error(`${operation} did not complete within ${timeoutMs}ms.`));
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function unverifiedCleanup(reason: string): ProcessCleanupResult {
  return { verified: false, remaining: [], tracked: [], reason };
}

function preserveCleanupFailure(
  cleanup: ProcessCleanupResult,
  reason: string,
): ProcessCleanupResult {
  return {
    ...cleanup,
    verified: false,
    reason: cleanup.reason ? `${cleanup.reason} ${reason}` : reason,
  };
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
  if (!trimmed) return null;
  if (/\b503\b|UNAVAILABLE|high demand/i.test(trimmed)) return "Tirion provider unavailable (503).";
  if (/\b401\b|\b403\b|unauthorized|permission denied/i.test(trimmed)) return "Tirion authentication or permission failure.";
  if (/\b429\b|rate limit/i.test(trimmed)) return "Tirion provider rate limit.";
  if (/\b502\b|\b504\b/i.test(trimmed)) return "Tirion provider unavailable (HTTP " + (trimmed.match(/\b(502|504)\b/)?.[1] ?? "5xx") + ").";
  if (/ECONNRESET|ECONNREFUSED|ETIMEDOUT|network|connectivity|connection (?:closed|failed|reset)|fetch failed|temporary failure/i.test(trimmed)) return "Tirion network temporarily unavailable.";
  return "Tirion reported diagnostic output on stderr.";
}

export function summarizeTirionDiagnostic(message: string | null): string | null {
  if (!message) return null;
  if (/\b503\b|UNAVAILABLE|high demand/i.test(message)) return "Tirion provider unavailable (503).";
  if (/\b401\b|\b403\b|unauthorized|permission denied/i.test(message)) return "Tirion authentication or permission failure.";
  if (/\b429\b|rate limit/i.test(message)) return "Tirion provider rate limit.";
  if (/\b502\b|\b504\b/i.test(message)) return "Tirion provider unavailable (HTTP " + (message.match(/\b(502|504)\b/)?.[1] ?? "5xx") + ").";
  if (/ECONNRESET|ECONNREFUSED|ETIMEDOUT|network|connectivity|connection (?:closed|failed|reset)|fetch failed|temporary failure/i.test(message)) return "Tirion network temporarily unavailable.";
  return "Tirion reported an unclassified error.";
}

export type TirionFixRunner = (request: TirionFixRequest) => Promise<TirionFixResult>;

export interface TirionLaunchFiles {
  readonly promptPath: string;
  readonly mcpConfigPath: string;
}

export function tirionBuildArgs(request: TirionFixRequest, resultPath: string,
  launchFiles?: TirionLaunchFiles | string): string[] {
  const files: TirionLaunchFiles = typeof launchFiles === "string"
    ? { promptPath: launchFiles, mcpConfigPath: join(dirname(resultPath), "mcp-config.json") }
    : launchFiles ?? { promptPath: join(dirname(resultPath), "prompt.txt"), mcpConfigPath: join(dirname(resultPath), "mcp-config.json") };
  return [
    "--build-provider-profile",
    request.provider,
    "--build-base-model",
    request.model,
    "--prompt",
    "@" + files.promptPath,
    "--mcp-config",
    "@" + files.mcpConfigPath,
    "--allow-tool",
    NIGHTSHIFT_MCP_ROUTE,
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
    "--access-profile",
    "nightshift_broker_only",
    "--verbose",
    "--ephemeral",
  ];
}

function mcpLaunchConfig(brokerPath: string, root: string,
  receiptPath: string, identity: BrokerIdentity): string {
  const require = createRequire(import.meta.url);
  const tsxCli = require.resolve("tsx/cli");
  return JSON.stringify({
    nightshift_broker: {
      transport: "stdio",
      command: process.execPath,
      args: ["--import", tsxCli, brokerPath],
      env: {
        NIGHTSHIFT_BROKER_ROOT: root,
        NIGHTSHIFT_BROKER_RECEIPT: receiptPath,
        NIGHTSHIFT_BROKER_IDENTITY: Buffer.from(JSON.stringify(identity), "utf8").toString("base64url"),
      },
    },
  });
}

export function createTirionFixRunner(
  dependencies: TirionFixRunnerDependencies = {},
): TirionFixRunner {
  const spawnProcess = dependencies.spawnOwnedProcess ?? spawnOwnedProcess;
  const startTracking = dependencies.beginProcessTracking ?? beginProcessTracking;
  const cleanupProcesses = dependencies.cleanupOwnedProcesses ?? cleanupOwnedProcesses;
  const timeoutGraceMs =
    dependencies.timeoutGraceMs ?? TIRION_PARENT_TIMEOUT_GRACE_SECONDS * 1000;
  const cleanupTimeoutMs = dependencies.cleanupTimeoutMs ?? DEFAULT_CLEANUP_DEADLINE_MS;

  return async (request) => {
    await mkdir(request.evidenceDir, { recursive: true });
    const stdoutPath = join(request.evidenceDir, "tirion-stdout.jsonl");
    const stderrPath = join(request.evidenceDir, "tirion-stderr.txt");
    const resultPath = join(request.evidenceDir, "tirion-result.json");
    const privateDir = await mkdtemp(join(request.evidenceDir, ".tirion-private-"));
    const privateResultPath = join(privateDir, "result.json");
    return withCleanup(async () => {
      const promptPath = join(privateDir, "prompt.txt");
      const brokerPath = join(dirname(fileURLToPath(import.meta.url)), "mcp-broker.ts");
      const resolvedBrokerPath = (await import("node:fs/promises")).realpath(brokerPath);
      const receiptPath = join(privateDir, "broker-receipts.jsonl");
      const sessionId = randomUUID();
      const identity: BrokerIdentity = {
        workflowId: request.workflowId ?? "unbound-workflow",
        issueKey: request.issueKey ?? "unbound-issue",
        worktreePath: request.worktreePath,
        attemptId: request.attemptId ?? "unbound-attempt",
        baseSha: request.baseSha ?? "unbound-base",
        repoPath: request.repoPath ?? request.worktreePath,
        sessionId,
      };
      const mcpConfigPath = join(privateDir, "mcp-config.json");
      await writeFile(promptPath,
        request.prompt + "\n\nUse only the Nightshift MCP broker tools for workspace access. Read relevant files with read_file and make permitted changes with write_file. Do not claim operations you did not perform.\n",
        { encoding: "utf8", flag: "wx", mode: 0o600 });
      await writeFile(mcpConfigPath,
        mcpLaunchConfig(await resolvedBrokerPath, request.worktreePath, receiptPath, identity),
        { encoding: "utf8", flag: "wx", mode: 0o600 });
      const args = tirionBuildArgs(request, privateResultPath, { promptPath, mcpConfigPath });

      const outcome = await new Promise<{
        exitCode: number;
        timedOut: boolean;
        stdout: Buffer;
        stderr: Buffer;
        processId: number | null;
        outputTruncated: boolean;
        cleanup: ProcessCleanupResult;
      }>((resolve, reject) => {
        void (async () => {
          const child = await spawnProcess(request.executable, args, {
            cwd: request.worktreePath,
            env: tirionEnv(),
          });
          const stdout = new BoundedOutput(STDOUT_LIMIT);
          const stderr = new BoundedOutput(STDERR_LIMIT);
          const trackerReady = startTracking(child.pid);
          void trackerReady.catch(() => undefined);
          let timedOut = false;
          let timer: NodeJS.Timeout | undefined;
          let finalization: Promise<void> | null = null;

          const finish = (code: number | null, timeoutTriggered = false): Promise<void> => {
            if (finalization) {
              return finalization;
            }
            timedOut ||= timeoutTriggered;
            if (timer) {
              clearTimeout(timer);
            }
            finalization = (async () => {
              let closeFailure: string | null = null;
              try {
                await waitWithin(child.close(), cleanupTimeoutMs, "Tirion process close");
              } catch (error) {
                closeFailure = error instanceof Error ? error.message : String(error);
              }

              let tracker: TirionProcessTracker | null = null;
              try {
                tracker = await waitWithin(trackerReady, cleanupTimeoutMs, "Tirion process tracking");
              } catch {
                tracker = null;
              }

              let cleanup: ProcessCleanupResult;
              try {
                cleanup = tracker
                  ? await waitWithin(
                      tracker.stopAndVerify([], { deadlineMs: cleanupTimeoutMs }),
                      cleanupTimeoutMs,
                      "Tirion process cleanup verification",
                    )
                  : await waitWithin(
                      cleanupProcesses({ rootPid: child.pid, deadlineMs: cleanupTimeoutMs }),
                      cleanupTimeoutMs,
                      "Tirion fallback process cleanup",
                    );
              } catch (error) {
                cleanup = unverifiedCleanup(
                  error instanceof Error ? error.message : String(error),
                );
              }
              if (closeFailure) {
                cleanup = preserveCleanupFailure(cleanup, closeFailure);
              }

              resolve({
                exitCode: code ?? 1,
                timedOut,
                stdout: stdout.truncated ? Buffer.alloc(0) : stdout.buffer(),
                stderr: stderr.truncated ? Buffer.alloc(0) : stderr.buffer(),
                outputTruncated: stdout.truncated || stderr.truncated,
                processId: child.pid,
                cleanup,
              });
            })().catch((error: unknown) => {
              resolve({
                exitCode: code ?? 1,
                timedOut,
                stdout: stdout.truncated ? Buffer.alloc(0) : stdout.buffer(),
                stderr: stderr.truncated ? Buffer.alloc(0) : stderr.buffer(),
                outputTruncated: stdout.truncated || stderr.truncated,
                processId: child.pid,
                cleanup: unverifiedCleanup(
                  error instanceof Error ? error.message : String(error),
                ),
              });
            });
            return finalization;
          };

          timer = setTimeout(
            () => {
              void finish(null, true);
            },
            (request.timeoutSeconds * 1000) + timeoutGraceMs,
          );
          const capture = (output: BoundedOutput, chunk: Buffer) => {
            output.push(chunk);
            if (output.truncated) void finish(1);
          };
          child.stdout.on("data", (chunk: Buffer) => capture(stdout, chunk));
          child.stderr.on("data", (chunk: Buffer) => capture(stderr, chunk));
          void child.exit.then(
            (code) => {
              void finish(code);
            },
            () => {
              void finish(1);
            },
          );
        })().catch(reject);
      });

      let brokerEvidence: BrokerReceiptSummary;
      try {
        const rawReceipts = await readBoundedTextFile(receiptPath, 8 * 1024 * 1024);
        brokerEvidence = verifyBrokerReceipts(rawReceipts, identity);
      } catch {
        brokerEvidence = { ...verifyBrokerReceipts("", identity), integrity: "invalid" };
      }
      await writeFile(join(request.evidenceDir, "broker-evidence.json"),
        JSON.stringify({ provenance: "broker-sidecar-diagnostic", ...brokerEvidence }, null, 2) + "\n",
        { encoding: "utf8", mode: 0o600 });

      if (outcome.outputTruncated) {
        const summary = { exitCode: outcome.exitCode, timedOut: outcome.timedOut, category: "output_limit" };
        await writeFile(stdoutPath, JSON.stringify({ type: "nightshift_output_omitted" }) + "\n", { encoding: "utf8", mode: 0o600 });
        await writeFile(stderrPath, JSON.stringify(summary) + "\n", { encoding: "utf8", mode: 0o600 });
        await writeFile(resultPath, JSON.stringify(summary) + "\n", { encoding: "utf8", mode: 0o600 });
        return {
          exitCode: outcome.exitCode === 0 ? 1 : outcome.exitCode, timedOut: outcome.timedOut,
          resultToolCalls: 0, finalText: "", evidence: summarizeToolEvidence([]),
          stdoutPath, resultPath, error: "Tirion subprocess output exceeded its limit; output omitted.",
          processId: outcome.processId, cleanupVerified: outcome.cleanup.verified,
          trackedProcesses: outcome.cleanup.tracked,
        };
      }
      let resultToolCalls = 0;
      let finalText = "";
      let resultText: string | null = null;
      try {
        resultText = await readBoundedTextFile(privateResultPath, 1024 * 1024);
        const result = JSON.parse(resultText) as {
          tools?: { calls?: number };
          final_text?: string;
          error?: string;
        };
        resultToolCalls = Number.isSafeInteger(result.tools?.calls) && (result.tools?.calls ?? -1) >= 0
          ? result.tools!.calls! : 0;
        finalText = redactSecrets(typeof result.final_text === "string" ? result.final_text : "");
      } catch {
        resultToolCalls = 0;
      }

      const stderrText = outcome.stderr.toString("utf8");
      const timedOut =
        outcome.timedOut || outcome.exitCode === 143 || stderrText.includes("--timeout elapsed");
      let evidence: ReturnType<typeof summarizeToolEvidence>;
      let invalidEvents = false;
      try {
        evidence = summarizeToolEvidence(parseTirionJsonl(outcome.stdout.toString("utf8"), request.worktreePath));
      } catch {
        // Return cleanup state even when the transcript cannot be trusted.
        evidence = summarizeToolEvidence([]);
        invalidEvents = true;
        resultToolCalls = 0;
      }
      // Persist metadata only. Agent transcripts and the agent-written result are not evidence files.
      const error = invalidEvents ? "Tirion returned invalid tool events." : summarizeTirionDiagnostic(extractTirionError(resultText, stderrText));
      const category = invalidEvents ? "invalid_events" : timedOut ? "timeout" : !outcome.cleanup.verified ? "cleanup_unverified"
        : outcome.exitCode !== 0 ? "process_failed" : "completed";
      const summary = { exitCode: outcome.exitCode, timedOut, resultToolCalls, toolCalls: evidence.toolCalls, category };
      await writeFile(stdoutPath, JSON.stringify({ type: "nightshift_output_summary", toolCalls: evidence.toolCalls }) + "\n", { encoding: "utf8", mode: 0o600 });
      await writeFile(stderrPath, JSON.stringify({ exitCode: outcome.exitCode, timedOut, category }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      await writeFile(resultPath, JSON.stringify(summary, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      return {
        exitCode: invalidEvents && outcome.exitCode === 0 ? 1 : outcome.exitCode,
        timedOut,
        resultToolCalls,
        finalText,
        evidence,
        stdoutPath,
        resultPath,
        error,
        processId: outcome.processId,
        cleanupVerified: outcome.cleanup.verified,
        trackedProcesses: outcome.cleanup.tracked,
        brokerEvidence,
      };
    }, () => removeTemporaryDirectory(privateDir));
  };
}

export const runRealTirionFix: TirionFixRunner = createTirionFixRunner();
