import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  AgentWorkflowRunner,
  FileOmegaDurableTaskJournalStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  defineWorkflow,
  echoModel,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent,
} from "@future-agi/omega-core";
import { createCheckpointSaver } from "../checkpoint-file.js";
import { appendRunLog, serializeRedactedJson } from "../log.js";

export interface ProbePaths {
  readonly dir: string;
  readonly effects: string;
  readonly checkpoint: string;
  readonly journal: string;
  readonly log: string;
}

export function probePaths(dir: string): ProbePaths {
  return {
    dir,
    effects: join(dir, "effects.jsonl"),
    checkpoint: join(dir, "checkpoint.json"),
    journal: join(dir, "journal.jsonl"),
    log: join(dir, "run.jsonl"),
  };
}

async function recordEffect(filePath: string, effect: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  await appendFile(filePath, serializeRedactedJson({ at: new Date().toISOString(), ...effect }, 0) + "\n", { encoding: "utf8", mode: 0o600 });
}

export function buildProbeWorkflow(paths: ProbePaths, hangDuringInvestigate: boolean) {
  const discover = tool({
    name: "discover_issues",
    description: "Record that issue discovery finished.",
    inputSchema: { shiftId: "string" },
    execute: async ({ shiftId }) => {
      const id = String(shiftId ?? "");
      await recordEffect(paths.effects, { step: "discover", shiftId: id });
      return { shiftId: id, discovered: 1 };
    },
  });

  const investigate = tool({
    name: "investigate_issue",
    description: "Record that investigation started, and hang when the drill asks for a crash.",
    inputSchema: { shiftId: "string" },
    execute: async ({ shiftId }) => {
      const id = String(shiftId ?? "");
      await recordEffect(paths.effects, { step: "investigate", shiftId: id });
      if (hangDuringInvestigate) {
        await new Promise(() => {
          setInterval(() => undefined, 1_000);
        });
      }
      return { shiftId: id, investigated: true };
    },
  });

  const writer = {
    id: "night-manager-probe",
    name: "Night Manager probe",
    instructions: "Reply with one short sentence confirming the probe finished.",
    model: "echo",
    tools: [] as string[],
  };

  const defined = defineWorkflow({
    id: "nightwatch-phase1-probe",
    name: "NightWatch phase 1 probe",
    steps: [
      inputStep(),
      toolStep("discover", discover, { arguments: { shiftId: "{{input.shiftId}}" } }),
      toolStep("investigate", investigate, { arguments: { shiftId: "{{input.shiftId}}" } }),
      agentStep("summarize", writer, {
        input: "Shift {{input.shiftId}} discovery finished. Write the confirmation.",
      }),
      outputStep("final", { inputFrom: "nodes.summarize.content" }),
    ],
  });

  return { defined, writer, tools: [discover, investigate] };
}

export function createProbeRunner(
  paths: ProbePaths,
  hangDuringInvestigate: boolean,
  journalRunId = "phase1-probe",
) {
  const { defined, writer, tools } = buildProbeWorkflow(paths, hangDuringInvestigate);
  const registry = new ToolRegistry();
  for (const definition of tools) {
    registry.register(definition);
  }
  const runtime = new OmegaRuntime({
    tools: registry,
    providers: new ProviderRegistry().register(echoModel()),
  });
  const saveCheckpoint = createCheckpointSaver(paths.checkpoint);
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: [writer],
    journal: {
      store: new FileOmegaDurableTaskJournalStore(paths.journal),
      runId: journalRunId,
    },
    onEvent: async (event: AgentWorkflowStreamEvent) => {
      await saveCheckpoint(event);
      if (event.kind === "workflow.checkpointed" && event.checkpoint) {
        await appendRunLog(paths.log, {
          event: "checkpoint",
          phase: event.checkpoint.phase,
          superstep: event.checkpoint.superstep,
          completed: event.checkpoint.completedNodeIds,
          next: event.checkpoint.nextNodeIds,
        });
      }
    },
  });
  return { runner, workflow: defined.workflow as AgentWorkflow };
}

export async function runProbe(paths: ProbePaths, shiftId: string, hangDuringInvestigate: boolean) {
  const { runner, workflow } = createProbeRunner(paths, hangDuringInvestigate);
  await appendRunLog(paths.log, { event: "shift_start", shiftId, mode: "probe" });
  return runner.run(workflow, { input: { shiftId } });
}

function resumeInput(checkpoint: AgentWorkflowCheckpoint) {
  const input = checkpoint.state.input;
  if (input === undefined) {
    throw new Error("Saved checkpoint is missing the workflow input.");
  }
  return input;
}

function isIndeterminateJournalFailure(run: { status: string; output: unknown }): boolean {
  return (
    run.status === "failed" &&
    typeof run.output === "object" &&
    run.output !== null &&
    "error" in run.output &&
    typeof run.output.error === "string" &&
    run.output.error.includes("external effect is indeterminate")
  );
}

export async function resumeProbe(
  paths: ProbePaths,
  checkpoint: AgentWorkflowCheckpoint,
  hangDuringInvestigate: boolean,
) {
  const input = resumeInput(checkpoint);
  await appendRunLog(paths.log, {
    event: "recovered",
    completed: checkpoint.completedNodeIds,
    next: checkpoint.nextNodeIds,
  });

  const first = createProbeRunner(paths, hangDuringInvestigate, "phase1-probe");
  const firstRun = await first.runner.resume(first.workflow, { input }, { checkpoint });
  if (!isIndeterminateJournalFailure(firstRun)) {
    return firstRun;
  }

  // Omega refuses to repeat a tool call left in the started state. The interrupted
  // investigation did not finish, so the next attempt uses a new journal run id
  // and resumes from the same checkpoint. Completed steps stay completed.
  await appendRunLog(paths.log, {
    event: "journal_indeterminate",
    next: checkpoint.nextNodeIds,
    action: "resume_with_new_journal_run_id",
  });
  const retry = createProbeRunner(paths, hangDuringInvestigate, "phase1-probe-retry");
  return retry.runner.resume(retry.workflow, { input }, { checkpoint });
}
