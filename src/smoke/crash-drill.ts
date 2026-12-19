import { spawn } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readSavedCheckpoint } from "../checkpoint-file.js";
import { appendRunLog } from "../log.js";
import { probePaths, resumeProbe } from "./probe-workflow.js";

async function readEffects(filePath: string): Promise<Array<{ step: string }>> {
  try {
    const raw = await readFile(filePath, "utf8");
    return raw
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { step: string });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

async function waitForStep(filePath: string, step: string, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const effects = await readEffects(filePath);
    if (effects.some((effect) => effect.step === step)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${step}`);
}

export async function runCrashDrill(dir: string) {
  const paths = probePaths(dir);
  const childScript = fileURLToPath(new URL("./crash-child.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", childScript, dir], {
    stdio: "ignore",
    cwd: process.cwd(),
  });

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

  await waitForStep(paths.effects, "investigate", 20_000);
  child.kill("SIGKILL");
  const exit = await exited;
  await appendRunLog(paths.log, {
    event: "process_exit",
    reason: "killed",
    code: exit.code,
    signal: exit.signal,
  });

  const saved = await readSavedCheckpoint(paths.checkpoint);
  const before = await readEffects(paths.effects);
  const resumed = await resumeProbe(paths, saved.checkpoint, false);
  const after = await readEffects(paths.effects);

  return {
    exit,
    checkpoint: saved.checkpoint,
    resumed,
    discoverBefore: before.filter((effect) => effect.step === "discover").length,
    investigateBefore: before.filter((effect) => effect.step === "investigate").length,
    discoverAfter: after.filter((effect) => effect.step === "discover").length,
    investigateAfter: after.filter((effect) => effect.step === "investigate").length,
    log: await readFile(paths.log, "utf8"),
  };
}

async function main(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "nightwatch-crash-"));
  const result = await runCrashDrill(dir);
  console.log(`killed: code=${result.exit.code} signal=${result.exit.signal}`);
  console.log(
    `checkpoint: completed [${result.checkpoint.completedNodeIds.join(", ")}] next [${result.checkpoint.nextNodeIds.join(", ")}]`,
  );
  console.log(`resumed: ${result.resumed.status}`);
  console.log(`resume output: ${JSON.stringify(result.resumed.output)}`);
  const failed = result.resumed.steps.find((step) => step.status === "failed");
  if (failed) {
    console.log(`failed step: ${failed.nodeId} ${failed.error ?? ""}`);
  }
  console.log(
    `effects: discover ${result.discoverBefore}->${result.discoverAfter}, investigate ${result.investigateBefore}->${result.investigateAfter}`,
  );
  console.log(`workdir: ${dir}`);
  if (
    result.resumed.status !== "succeeded" ||
    result.discoverAfter !== 1 ||
    result.checkpoint.nextNodeIds[0] !== "investigate"
  ) {
    process.exitCode = 1;
  }
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
  await main();
}
