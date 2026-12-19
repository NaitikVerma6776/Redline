import { access } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
} from "@future-agi/omega-core";
import { redactSecrets } from "../log.js";
import { runCommand } from "./process.js";

export interface TirionBuildSelection {
  readonly provider: string;
  readonly model: string;
}

export interface TirionProbe {
  readonly executable: string;
  readonly version: string;
  readonly build: TirionBuildSelection;
}

export function tirionEnv(): NodeJS.ProcessEnv {
  const allowed = [
    "PATH",
    "PATHEXT",
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "LOCALAPPDATA",
    "APPDATA",
    "TIRION_HOME",
    "ComSpec",
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const name of allowed) {
    const value = process.env[name];
    if (value) {
      env[name] = value;
    }
  }
  return env;
}

export async function resolveTirionExecutable(configuredPath: string): Promise<string> {
  await access(configuredPath);
  return configuredPath;
}

export async function readTirionVersion(executable: string): Promise<string> {
  const result = await runCommand(executable, ["--version"], {
    env: tirionEnv(),
    timeoutMs: 20_000,
  });
  if (result.exitCode !== 0) {
    throw new Error(redactSecrets(result.stderr || result.stdout || "tirion --version failed"));
  }
  return result.stdout.trim();
}

export async function readTirionBuildSelection(executable: string): Promise<TirionBuildSelection> {
  const result = await runCommand(executable, ["config", "dump"], {
    env: tirionEnv(),
    timeoutMs: 20_000,
  });
  if (result.exitCode !== 0) {
    throw new Error(redactSecrets(result.stderr || "tirion config dump failed"));
  }
  const providerMatch = result.stdout.match(/^# provider = (\S+)/m);
  const modelMatch = result.stdout.match(/^build_base_model_fallback = "([^"]+)"/m);
  const provider = providerMatch?.[1];
  const model = modelMatch?.[1];
  if (!provider || !model) {
    throw new Error("Tirion config dump did not report the Build provider and model.");
  }
  return { provider, model };
}

export async function probeTirion(executable: string): Promise<TirionProbe> {
  const resolved = await resolveTirionExecutable(executable);
  return {
    executable: resolved,
    version: await readTirionVersion(resolved),
    build: await readTirionBuildSelection(resolved),
  };
}

export async function superviseTirionVersion(executable: string): Promise<{
  readonly status: string;
  readonly stdout: string;
  readonly exitCode: number | null;
}> {
  const dir = await mkdtemp(join(tmpdir(), "redline-tirion-supervisor-"));
  const profile = createShellSubagentProfile({
    id: "tirion-version",
    name: "Tirion version",
    command: executable,
    args: ["--version"],
    timeoutMs: 20_000,
    env: Object.fromEntries(
      Object.entries(tirionEnv()).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    ),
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
      task: "print the Tirion version",
      profile,
      sandbox,
    });
    const finished = await supervisor.wait(started.id);
    return {
      status: finished.status,
      stdout: redactSecrets(finished.result?.stdout ?? ""),
      exitCode: finished.result?.exitCode ?? null,
    };
  } finally {
    supervisor.dispose();
  }
}
