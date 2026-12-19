import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
} from "@future-agi/omega-core";

async function main(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "nightwatch-subagent-"));
  const profile = createShellSubagentProfile({
    id: "node-probe",
    name: "Node probe",
    command: process.execPath,
    args: ["-e", "process.stdout.write('nightwatch-subagent-ok')"],
    timeoutMs: 15_000,
  });
  const sandbox = new LocalSandbox({
    mode: "local",
    root: dir,
    inheritEnv: false,
  });
  const store = new FileSubagentSessionStore(join(dir, "sessions.json"));
  const supervisor = new SubagentSupervisor({ store });
  try {
    const started = await supervisor.start({
      task: "print the probe token",
      profile,
      sandbox,
    });
    const finished = await supervisor.wait(started.id);
    console.log(`status: ${finished.status}`);
    console.log(`stdout: ${finished.result?.stdout ?? ""}`);
    console.log(`exit: ${finished.result?.exitCode ?? "none"}`);
    if (finished.status !== "succeeded" || !finished.result?.stdout.includes("nightwatch-subagent-ok")) {
      process.exitCode = 1;
    }
  } finally {
    supervisor.dispose();
  }
}

await main();
