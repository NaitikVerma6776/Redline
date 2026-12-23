import { access } from "node:fs/promises";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { CommandTimeoutCleanupError, runCommand, testSubprocessEnvironment } from "./process.js";
import { redactSecrets } from "../log.js";

export const REPOSITORY_TEST_TIMEOUT_MS = 300_000;

export interface TestRunResult {
  readonly command: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly passed: boolean;
  readonly timedOut: boolean;
}

export function sanitizeTestRunResult(result: TestRunResult): TestRunResult {
  return { ...result, stdout: redactSecrets(result.stdout), stderr: redactSecrets(result.stderr) };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function detectTestCommand(repo: string): Promise<string> {
  const packagePath = join(repo, "package.json");
  if (await exists(packagePath)) {
    const pkg = JSON.parse(await readFile(packagePath, "utf8")) as {
      scripts?: Record<string, unknown>;
    };
    if (typeof pkg.scripts?.["test:offline"] === "string") {
      return "npm run test:offline";
    }
    throw new Error('No "test:offline" package script was found for automated validation.');
  }
  throw new Error("No package.json test configuration was found.");
}

export async function runRepositoryTests(
  repo: string,
  timeoutMs = REPOSITORY_TEST_TIMEOUT_MS,
): Promise<TestRunResult> {
  const command = await detectTestCommand(repo);
  const env = testSubprocessEnvironment();
  try {
    const result =
      process.platform === "win32"
        ? await runCommand("cmd.exe", ["/c", "npm", "run", "test:offline"], { cwd: repo, env, timeoutMs })
        : await runCommand("npm", ["run", "test:offline"], { cwd: repo, env, timeoutMs });
    return sanitizeTestRunResult({
      command,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
      passed: result.timedOut === false && result.exitCode === 0,
    });
  } catch (error) {
    if (!(error instanceof CommandTimeoutCleanupError)) {
      throw error;
    }
    return sanitizeTestRunResult({
      command,
      exitCode: 1,
      stdout: "",
      stderr: error.message,
      timedOut: true,
      passed: false,
    });
  }
}

export async function runRelevantRepositoryTests(
  repo: string,
  issueFile: string | null,
  timeoutMs = REPOSITORY_TEST_TIMEOUT_MS,
): Promise<TestRunResult> {
  void issueFile;
  return runRepositoryTests(repo, timeoutMs);
}

export function formatTestEvidence(result: TestRunResult): string {
  return redactSecrets([
    result.command,
    `exitCode=${result.exitCode}`,
    `timedOut=${result.timedOut}`,
    result.stdout,
    result.stderr,
  ].join("\n"));
}

export function repositoryTestFailureReason(
  result: TestRunResult,
  stage: "fix" | "proposal",
): string {
  if (result.timedOut) {
    return stage === "proposal"
      ? "Repository tests timed out before proposal."
      : "Repository tests timed out after the proposed fix.";
  }
  return stage === "proposal"
    ? `Repository tests failed before proposal. Exit code ${result.exitCode}.`
    : `Repository tests failed after the proposed fix. Exit code ${result.exitCode}.`;
}
