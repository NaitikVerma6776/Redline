import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  FileOmegaDurableTaskJournalStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  echoModel,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowStreamEvent,
} from "@future-agi/omega-core";
import { createCheckpointSaver, readSavedCheckpoint } from "../checkpoint-file.js";
import { appendRunLog } from "../log.js";
import type { RedlinePaths } from "../paths.js";

export async function ensureOmegaDirectories(paths: RedlinePaths): Promise<void> {
  await mkdir(paths.checkpoints, { recursive: true });
  await mkdir(paths.journals, { recursive: true });
  await mkdir(paths.sessions, { recursive: true });
  await mkdir(paths.runs, { recursive: true });
}

export async function runOmegaCheckpointProbe(paths: RedlinePaths, shiftId: string) {
  await ensureOmegaDirectories(paths);
  const checkpointPath = join(paths.checkpoints, `${shiftId}.json`);
  const journalPath = join(paths.journals, `${shiftId}.jsonl`);
  const logPath = join(paths.runs, `${shiftId}.jsonl`);

  const ping = tool({
    name: "redline_checkpoint_probe",
    description: "Record that the Omega adapter can checkpoint a completed step.",
    inputSchema: { shiftId: "string" },
    execute: async ({ shiftId: id }) => ({ shiftId: String(id ?? ""), probed: true }),
  });
  const defined = defineWorkflow({
    id: "redline-omega-checkpoint-probe",
    name: "Redline Omega checkpoint probe",
    steps: [
      inputStep(),
      toolStep("probe", ping, { arguments: { shiftId: "{{input.shiftId}}" } }),
      outputStep("final", { inputFrom: "nodes.probe.probed" }),
    ],
  });
  const registry = new ToolRegistry();
  registry.register(ping);
  const runtime = new OmegaRuntime({
    tools: registry,
    providers: new ProviderRegistry().register(echoModel()),
  });
  const saveCheckpoint = createCheckpointSaver(checkpointPath);
  const runner = new AgentWorkflowRunner({
    runtime,
    journal: {
      store: new FileOmegaDurableTaskJournalStore(journalPath),
      runId: `redline-${shiftId}`,
    },
    onEvent: async (event: AgentWorkflowStreamEvent) => {
      await saveCheckpoint(event);
      if (event.kind === "workflow.checkpointed" && event.checkpoint) {
        await appendRunLog(logPath, {
          event: "checkpoint",
          shiftId,
          phase: event.checkpoint.phase,
          completed: event.checkpoint.completedNodeIds,
          next: event.checkpoint.nextNodeIds,
        });
      }
    },
  });

  const run = await runner.run(defined.workflow as AgentWorkflow, { input: { shiftId } });
  const saved = await readSavedCheckpoint(checkpointPath);
  return {
    status: run.status,
    checkpointPhase: saved.checkpoint.phase,
    completed: saved.checkpoint.completedNodeIds,
    checkpointPath,
    logPath,
  };
}
