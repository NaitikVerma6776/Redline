import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { tirionEnv } from "../adapters/tirion.js";
import { redactSecrets } from "../log.js";
import { parseTirionJsonl, summarizeToolEvidence, type TirionExecutionEvidence } from "./tools.js";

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
}

export type TirionFixRunner = (request: TirionFixRequest) => Promise<TirionFixResult>;

export const runRealTirionFix: TirionFixRunner = async (request) => {
  await mkdir(request.evidenceDir, { recursive: true });
  const stdoutPath = join(request.evidenceDir, "tirion-stdout.jsonl");
  const stderrPath = join(request.evidenceDir, "tirion-stderr.txt");
  const resultPath = join(request.evidenceDir, "tirion-result.json");
  const args = [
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

  const outcome = await new Promise<{ exitCode: number; timedOut: boolean; stdout: Buffer; stderr: Buffer }>(
    (resolve, reject) => {
      const child = spawn(request.executable, args, {
        cwd: request.worktreePath,
        env: tirionEnv(),
        windowsHide: true,
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, (request.timeoutSeconds + 15) * 1000);
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({
          exitCode: code ?? 1,
          timedOut,
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr),
        });
      });
    },
  );

  await writeFile(stdoutPath, outcome.stdout);
  await writeFile(stderrPath, redactSecrets(outcome.stderr.toString("utf8")), "utf8");

  let resultToolCalls = 0;
  let finalText = "";
  try {
    const result = JSON.parse(await readFile(resultPath, "utf8")) as {
      tools?: { calls?: number };
      final_text?: string;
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
  };
};
