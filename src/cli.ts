import { loadConfig, loadDotEnv, loadWindowsUserSecrets, publicConfig } from "./config.js";
import { redlinePaths } from "./paths.js";
import { runAdapterCheck } from "./adapters/check.js";
import { SonarClient } from "./adapters/sonar.js";
import { scanProductionProject, writeScanReport } from "./scan/scanner.js";
import { assertProductionFixTarget, runFixEngine } from "./fix/engine.js";
import { runProposalEngine } from "./propose/engine.js";
import { join } from "node:path";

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

  if (command === "scan") {
    const client = new SonarClient(config.sonarHostUrl, config.sonarToken);
    const report = await scanProductionProject(config, client);
    const reportPath = await writeScanReport(redlinePaths(root), report);
    console.log(JSON.stringify({ reportPath, report }, null, 2));
    if (report.scannerStatus !== "success") {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "fix") {
    assertProductionFixTarget(root);
    const client = new SonarClient(config.sonarHostUrl, config.sonarToken);
    const scan = await scanProductionProject(config, client);
    await writeScanReport(redlinePaths(root), scan);
    const report = await runFixEngine(config, redlinePaths(root), scan, {
      repoPath: root,
      defaultBranch: "main",
      startPoint: "HEAD",
      worktreeRoot: join(root, ".omega", "worktrees"),
    });
    console.log(JSON.stringify(report, null, 2));
    if (report.status === "failed" || report.status === "rejected") {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "propose") {
    assertProductionFixTarget(root);
    const client = new SonarClient(config.sonarHostUrl, config.sonarToken);
    const scan = await scanProductionProject(config, client);
    await writeScanReport(redlinePaths(root), scan);
    if (!scan.eligibleForPhase2C) {
      const report = await runProposalEngine(config, redlinePaths(root), {
        repoPath: root,
        defaultBranch: "main",
        scan,
        fix: {
          started: false,
          status: "no_eligible_issue",
          reason: "No autonomous fix was started.",
          issueKey: null,
          branch: null,
          worktreePath: null,
          changedFiles: [],
          testPassed: null,
          toolCalls: 0,
          defaultBranchShaBefore: "",
          defaultBranchShaAfter: "",
          evidenceDir: null,
        },
      });
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    const fix = await runFixEngine(config, redlinePaths(root), scan, {
      repoPath: root,
      defaultBranch: "main",
      startPoint: "HEAD",
      worktreeRoot: join(root, ".omega", "worktrees"),
    });
    const report = await runProposalEngine(config, redlinePaths(root), {
      repoPath: root,
      defaultBranch: "main",
      scan,
      fix,
    });
    console.log(JSON.stringify(report, null, 2));
    if (report.status === "failed" || report.status === "rejected") {
      process.exitCode = 1;
    }
    return;
  }

  console.error("Usage: redline <config show|adapters check|scan|fix|propose>");
  process.exitCode = 1;
}

await main();
