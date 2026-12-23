import { readFile } from "node:fs/promises";
import { writePrivateAtomic } from "./private-file.js";
import { serializePrivateState } from "./log.js";
import type { AgentWorkflowCheckpoint, AgentWorkflowStreamEvent } from "@future-agi/omega-core";

export interface SavedCheckpoint {
  readonly workflowRunId: string;
  readonly checkpoint: AgentWorkflowCheckpoint;
}

export function createCheckpointSaver(filePath: string) {
  return async (event: AgentWorkflowStreamEvent): Promise<void> => {
    if (event.kind !== "workflow.checkpointed" || !event.checkpoint) {
      return;
    }
    const payload: SavedCheckpoint = {
      workflowRunId: event.workflowRunId,
      checkpoint: event.checkpoint,
    };
    const serialized = serializePrivateState(payload);
    await writePrivateAtomic(filePath, serialized);
  };
}

export async function readSavedCheckpoint(filePath: string): Promise<SavedCheckpoint> {
  const raw = await readFile(filePath, "utf8");
  return JSON.parse(raw) as SavedCheckpoint;
}
