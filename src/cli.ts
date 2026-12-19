import { loadConfig, loadDotEnv, loadWindowsUserSecrets, publicConfig } from "./config.js";
import { redlinePaths } from "./paths.js";
import { runAdapterCheck } from "./adapters/check.js";

async function main(): Promise<void> {
  const root = process.cwd();
  await loadDotEnv(root);
  await loadWindowsUserSecrets();
  const [command, subcommand] = process.argv.slice(2);
  const config = loadConfig();

  if (command === "config" && subcommand === "show") {
    console.log(JSON.stringify(publicConfig(config), null, 2));
    return;
  }

  if (command === "adapters" && subcommand === "check") {
    const result = await runAdapterCheck(config, redlinePaths(root));
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) {
      process.exitCode = 1;
    }
    return;
  }

  console.error("Usage: redline <config show|adapters check>");
  process.exitCode = 1;
}

await main();
