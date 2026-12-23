import { loadConfig, loadDotEnv, loadWindowsUserSecrets, publicConfig } from "./config.js";
import { redlinePaths } from "./paths.js";
import { runAdapterCheck } from "./adapters/check.js";
import { SonarClient } from "./adapters/sonar.js";
import { scanProductionProject, writeScanReport } from "./scan/scanner.js";
import { assertProductionFixTarget, runFixEngine, selectEligibleIssue } from "./fix/engine.js";
import { runProposalEngine } from "./propose/engine.js";
import { resumeShift, shiftPaths, writePhase2eReport } from "./workflow/engine.js";
import { createRunnerControl, inspectActiveWorkflow, installShutdownHandlers, runUnattendedShift } from "./workflow/runner.js";
import { readSavedCheckpoint } from "./checkpoint-file.js";
import { readWorkflowState, activeWorkflowPath } from "./workflow/state.js";
import { acquireLock, releaseLock } from "./workflow/lock.js";
import { startDashboardServer } from "./dashboard/server.js";
import { join } from "node:path";

async function main(): Promise<void> {
  const root = process.cwd();
  await loadDotEnv(root);
  const [command, subcommand] = process.argv.slice(2);
  if (command !== "dashboard") {
    await loadWindowsUserSecrets();
  }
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
    const paths = redlinePaths(root);
    const workflowId = `cli-fix-${Date.now()}`;
    const issue = selectEligibleIssue(scan);
    if (issue) {
      await acquireLock(paths.locks, `issue-${issue.key}`, workflowId);
    }
    let report;
    try {
      report = await runFixEngine(config, paths, scan, {
        repoPath: root,
        defaultBranch: "main",
        startPoint: "HEAD",
        worktreeRoot: join(root, ".omega", "worktrees"),
        workflowId,
      });
    } finally {
      if (issue) {
        await releaseLock(paths.locks, `issue-${issue.key}`, workflowId);
      }
    }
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
    const paths = redlinePaths(root);
    const workflowId = `cli-propose-${Date.now()}`;
    const issue = selectEligibleIssue(scan);
    if (issue) {
      await acquireLock(paths.locks, `issue-${issue.key}`, workflowId);
    }
    try {
      const fix = await runFixEngine(config, paths, scan, {
        repoPath: root,
        defaultBranch: "main",
        startPoint: "HEAD",
        worktreeRoot: join(root, ".omega", "worktrees"),
        workflowId,
      });
      const report = await runProposalEngine(config, paths, {
        repoPath: root,
        defaultBranch: "main",
        scan,
        fix,
      });
      console.log(JSON.stringify(report, null, 2));
      if (report.status === "failed" || report.status === "rejected") {
        process.exitCode = 1;
      }
    } finally {
      if (issue) {
        await releaseLock(paths.locks, `issue-${issue.key}`, workflowId);
      }
    }
    return;
  }

  if (command === "shift") {
    assertProductionFixTarget(root);
    const paths = redlinePaths(root);
    const control = createRunnerControl();
    installShutdownHandlers(control, join(paths.runs, "phase2e-shift.jsonl"));
    const result = await runUnattendedShift({
      config,
      paths,
      repoPath: root,
      control,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "recover") {
    assertProductionFixTarget(root);
    const paths = redlinePaths(root);
    const decision = await inspectActiveWorkflow(paths, config.stallMs);
    if (decision.action !== "resume" || !decision.state) {
      console.log(JSON.stringify(decision, null, 2));
      if (decision.action === "needs_human" || decision.action === "refuse_overlap") {
        process.exitCode = 1;
      }
      return;
    }
    const saved = await readSavedCheckpoint(shiftPaths(paths, decision.state.workflowId).checkpoint);
    const run = await resumeShift(
      { config, paths, repoPath: root },
      decision.state.workflowId,
      saved.checkpoint,
    );
    const state = await readWorkflowState(activeWorkflowPath(paths.workflows));
    await writePhase2eReport(paths, state);
    console.log(JSON.stringify({ decision, status: run.status, state }, null, 2));
    return;
  }

  if (command === "dashboard") {
    const server = await startDashboardServer({
      paths: redlinePaths(root),
      port: config.dashboardPort,
      refreshMs: config.dashboardRefreshMs,
      stallMs: config.stallMs,
    });
    console.log(`Redline dashboard listening on http://127.0.0.1:${server.port}`);
    return;
  }

  console.error("Usage: redline <config show|adapters check|scan|fix|propose|shift|recover|dashboard>");
  process.exitCode = 1;
}

await main();
