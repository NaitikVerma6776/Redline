import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "../config.js";
import { serializeRedactedJson } from "../log.js";
import { redlinePaths } from "../paths.js";
import type { ScanReport } from "../scan/types.js";
import { startShift } from "./engine.js";

const root = process.argv[2];
if (!root) {
  throw new Error("shift child needs a runtime root");
}
const runtimeRoot = root;

const effects = join(runtimeRoot, "effects.jsonl");

async function record(step: string): Promise<void> {
  await mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
  await appendFile(effects, serializeRedactedJson({ step, at: new Date().toISOString() }, 0) + "\n",
    { encoding: "utf8", mode: 0o600 });
}

const scan: ScanReport = {
  repository: "NaitikVerma6776/nightshift",
  projectKey: "NaitikVerma6776_nightshift",
  analysisId: "fixture-analysis",
  scannedAt: new Date().toISOString(),
  totalIssues: 1,
  countsByType: { BUG: 1 },
  countsBySeverity: { MAJOR: 1 },
  issues: [
    {
      key: "AaFixture1",
      rule: "javascript:S1764",
      severity: "MAJOR",
      type: "BUG",
      category: "BUG",
      component: "NaitikVerma6776_nightshift:sample.js",
      filePath: "sample.js",
      line: 2,
      message: "Correct one of the identical sub-expressions.",
      status: "OPEN",
      priority: 330,
      manualReview: false,
      reviewReason: null,
      eligibleForPhase2C: true,
    },
  ],
  manualReview: [],
  scannerStatus: "success",
  eligibleForPhase2C: true,
  error: null,
};

await startShift(
  {
    config: loadConfig(),
    paths: redlinePaths(runtimeRoot),
    repoPath: runtimeRoot,
    hangDuringFix: true,
  },
  "shift-child",
  {
    async findOpenPullRequest() {
      return undefined;
    },
    async scan() {
      await record("scan");
      return scan;
    },
    async fix() {
      await record("fix");
      throw new Error("fix should hang before returning");
    },
    async propose() {
      await record("propose");
      throw new Error("propose should not run in the child");
    },
  },
);
