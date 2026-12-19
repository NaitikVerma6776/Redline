import { probePaths, runProbe } from "./probe-workflow.js";

const dir = process.argv[2];
if (!dir) {
  throw new Error("crash child needs a working directory");
}

await runProbe(probePaths(dir), "crash-1", true);
