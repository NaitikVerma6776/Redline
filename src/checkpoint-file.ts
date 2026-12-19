import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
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
    await mkdir(dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(payload), "utf8");
    await rename(temporaryPath, filePath);
  };
}

export async function readSavedCheckpoint(filePath: string): Promise<SavedCheckpoint> {
  const raw = await readFile(filePath, "utf8");
  return JSON.parse(raw) as SavedCheckpoint;
}
