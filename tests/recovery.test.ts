import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SqliteWorkflowRunStore } from "@future-agi/omega-core";
import { readSavedCheckpoint } from "../src/checkpoint-file.js";
import { runCrashDrill } from "../src/smoke/crash-drill.js";
import { probePaths, runProbe } from "../src/smoke/probe-workflow.js";

test("phase 1 probe workflow checkpoints and stores a succeeded run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nightwatch-test-smoke-"));
  const paths = probePaths(dir);
  const run = await runProbe(paths, "test-smoke", false);
  assert.equal(run.status, "succeeded");
  assert.deepEqual(
    run.steps.map((step) => step.nodeId),
    ["input", "discover", "investigate", "summarize", "final"],
  );

  const saved = await readSavedCheckpoint(paths.checkpoint);
  assert.equal(saved.checkpoint.phase, "finished");

  const store = await SqliteWorkflowRunStore.open(join(dir, "runs.sqlite"));
  const { buildProbeWorkflow } = await import("../src/smoke/probe-workflow.js");
  await store.save({
    workflow: buildProbeWorkflow(paths, false).defined.workflow,
    input: { input: { shiftId: "test-smoke" } },
    run,
  });
  const stored = await store.get(run.id);
  store.close();
  assert.equal(stored?.status, "succeeded");
});

test("crash drill resumes at the interrupted step and does not repeat discovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nightwatch-test-crash-"));
  const result = await runCrashDrill(dir);

  assert.equal(result.checkpoint.nextNodeIds[0], "investigate");
  assert.ok(result.checkpoint.completedNodeIds.includes("discover"));
  assert.equal(result.discoverBefore, 1);
  assert.equal(result.discoverAfter, 1);
  assert.equal(result.investigateBefore, 1);
  assert.ok(result.investigateAfter >= 2);
  assert.equal(result.resumed.status, "succeeded");
  assert.equal(
    result.resumed.steps.some((step) => step.nodeId === "discover" && step.status === "succeeded"),
    true,
  );
  assert.match(result.log, /"event":"recovered"/);
  assert.match(result.log, /"event":"process_exit"/);
  assert.match(result.log, /"event":"journal_indeterminate"/);

  const effects = await readFile(join(dir, "effects.jsonl"), "utf8");
  assert.equal(effects.trim().split("\n").filter((line) => line.includes('"discover"')).length, 1);
});
