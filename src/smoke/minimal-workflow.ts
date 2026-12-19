import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteWorkflowRunStore } from "@future-agi/omega-core";
import { probePaths, runProbe } from "./probe-workflow.js";

async function main(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "nightwatch-smoke-"));
  const paths = probePaths(dir);
  const run = await runProbe(paths, "smoke-1", false);
  const store = await SqliteWorkflowRunStore.open(join(dir, "runs.sqlite"));
  await store.save({
    workflow: (await import("./probe-workflow.js")).buildProbeWorkflow(paths, false).defined.workflow,
    input: { input: { shiftId: "smoke-1" } },
    run,
  });
  const stored = await store.get(run.id);
  store.close();

  const effects = (await readFile(paths.effects, "utf8")).trim().split("\n");
  console.log(`status: ${run.status}`);
  console.log(`steps: ${run.steps.map((step) => step.nodeId).join(" -> ")}`);
  console.log(`effects: ${effects.length}`);
  console.log(`stored: ${stored?.status ?? "missing"}`);
  console.log(`workdir: ${dir}`);
  if (run.status !== "succeeded" || stored?.status !== "succeeded") {
    process.exitCode = 1;
  }
}

await main();
