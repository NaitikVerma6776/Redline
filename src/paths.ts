import { join } from "node:path";

export interface RedlinePaths {
  readonly root: string;
  readonly runs: string;
  readonly evidence: string;
  readonly omega: string;
  readonly checkpoints: string;
  readonly journals: string;
  readonly sessions: string;
  readonly workflows: string;
  readonly locks: string;
}

export function redlinePaths(root: string): RedlinePaths {
  return {
    root,
    runs: join(root, "runs"),
    evidence: join(root, "evidence"),
    omega: join(root, ".omega"),
    checkpoints: join(root, ".omega", "checkpoints"),
    journals: join(root, ".omega", "journals"),
    sessions: join(root, ".omega", "sessions"),
    workflows: join(root, ".omega", "workflows"),
    locks: join(root, ".omega", "locks"),
  };
}
