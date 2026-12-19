import { access } from "node:fs/promises";
import { join } from "node:path";
import { runCommand } from "./process.js";

export interface TestRunResult {
  readonly command: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly passed: boolean;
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
  if (await exists(join(repo, "package.json"))) {
    return "npm test";
  }
  throw new Error("No package.json test command was found.");
}

export async function runRepositoryTests(repo: string, timeoutMs = 120_000): Promise<TestRunResult> {
  const command = await detectTestCommand(repo);
  const result =
    process.platform === "win32"
      ? await runCommand("cmd.exe", ["/c", "npm", "test"], { cwd: repo, timeoutMs })
      : await runCommand("npm", ["test"], { cwd: repo, timeoutMs });
  return {
    command,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    passed: result.exitCode === 0,
  };
}

export async function runRelevantRepositoryTests(
  repo: string,
  issueFile: string | null,
  timeoutMs = 120_000,
): Promise<TestRunResult> {
  if (issueFile) {
    const base = issueFile.replace(/\.[^.]+$/, "");
    for (const candidate of [`${base}.test.js`, `${base}.test.ts`, `${base}.spec.js`]) {
      if (await exists(join(repo, candidate))) {
        const result = await runCommand("node", [candidate], { cwd: repo, timeoutMs });
        return {
          command: `node ${candidate}`,
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
          passed: result.exitCode === 0,
        };
      }
    }
  }
  return runRepositoryTests(repo, timeoutMs);
}
