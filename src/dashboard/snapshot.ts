import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { FixAttemptReport } from "../fix/engine.js";
import { redactSecrets } from "../log.js";
import type { RedlinePaths } from "../paths.js";
import type { ProposalReport } from "../propose/types.js";
import type { ScanReport, ScannedIssue } from "../scan/types.js";
import { inspectActiveWorkflow } from "../workflow/runner.js";
import {
  readWorkflowState,
  type WorkflowStage,
  type WorkflowState,
} from "../workflow/state.js";

export type DashboardMetric =
  | { readonly available: true; readonly value: number }
  | { readonly available: false; readonly reason: string };

export type DisplayStage = "scan" | "fix" | "propose" | "completed" | "failed" | "unavailable";

export interface DashboardHistoryItem {
  readonly issueKey: string;
  readonly severity: string | null;
  readonly filesChanged: readonly string[] | null;
  readonly testResult: string;
  readonly qualityGate: string | null;
  readonly pullRequestUrl: string | null;
}

export interface DashboardRecoveryEvent {
  readonly timestamp: string | null;
  readonly event: string;
  readonly detail: string;
}

export interface DashboardSnapshot {
  readonly generatedAt: string;
  readonly refreshMs: number;
  readonly repository: string | null;
  readonly projectKey: string | null;
  readonly overview: {
    readonly workflowStatus: string;
    readonly totalScans: DashboardMetric;
    readonly issuesDiscovered: DashboardMetric;
    readonly fixesAttempted: DashboardMetric;
    readonly fixesCompleted: DashboardMetric;
    readonly validationsSucceeded: DashboardMetric;
    readonly validationsFailed: DashboardMetric;
    readonly pullRequestsCreated: DashboardMetric;
  };
  readonly live: {
    readonly stage: DisplayStage;
    readonly workflowId: string | null;
    readonly lastActivityAt: string | null;
    readonly progress: string;
    readonly error: string | null;
    readonly status: string;
  };
  readonly history: {
    readonly available: boolean;
    readonly reason: string | null;
    readonly items: readonly DashboardHistoryItem[];
  };
  readonly recovery: {
    readonly previousStatus: string | null;
    readonly previousWorkflowId: string | null;
    readonly events: readonly DashboardRecoveryEvent[];
    readonly retryAttempts: Readonly<Record<string, number>> | null;
    readonly humanInterventionRequired: boolean;
    readonly humanInterventionReason: string | null;
  };
  readonly safety: {
    readonly defaultBranchProtection: string;
    readonly autoMerge: string;
    readonly qualityGateEnforcement: string;
    readonly secretRedaction: string;
  };
}

interface LoadedJson {
  readonly path: string;
  readonly value: unknown;
}

function unavailable(reason: string): DashboardMetric {
  return { available: false, reason };
}

function available(value: number): DashboardMetric {
  return { available: true, value };
}

async function readJson(filePath: string): Promise<LoadedJson | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return { path: filePath, value: JSON.parse(raw) as unknown };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    return { path: filePath, value: { malformed: true, error: error instanceof Error ? error.message : String(error) } };
  }
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asScanReport(value: unknown): ScanReport | null {
  if (!isRecord(value) || (value.scannerStatus !== "success" && value.scannerStatus !== "failed")) {
    return null;
  }
  if (typeof value.totalIssues !== "number" || !Array.isArray(value.issues)) {
    return null;
  }
  return value as unknown as ScanReport;
}

function asFixReport(value: unknown): FixAttemptReport | null {
  if (!isRecord(value) || typeof value.status !== "string" || typeof value.started !== "boolean") {
    return null;
  }
  return value as unknown as FixAttemptReport;
}

function asProposalReport(value: unknown): ProposalReport | null {
  if (!isRecord(value) || typeof value.status !== "string" || typeof value.pullRequestCreated !== "boolean") {
    return null;
  }
  return value as unknown as ProposalReport;
}

function displayStage(state: WorkflowState | null, malformed: boolean): DisplayStage {
  if (malformed) {
    return "failed";
  }
  if (!state) {
    return "unavailable";
  }
  if (state.status === "failed" || state.status === "needs_human") {
    return "failed";
  }
  if (state.status === "succeeded" || state.stage === "finished" || state.stage === "report") {
    return "completed";
  }
  if (state.stage === "fix") {
    return "fix";
  }
  if (state.stage === "propose") {
    return "propose";
  }
  return "scan";
}

function progressText(state: WorkflowState | null): string {
  if (!state) {
    return "No workflow state is available.";
  }
  const tracked: WorkflowStage[] = ["scan", "fix", "propose"];
  const done = tracked.filter((stage) => state.completedStages.includes(stage)).length;
  return `${done} of ${tracked.length} stages complete`;
}

function testResultLabel(value: boolean | null | undefined): string {
  if (value === true) {
    return "passed";
  }
  if (value === false) {
    return "failed";
  }
  return "Not run";
}

function shaProtection(before: string | null | undefined, after: string | null | undefined): string {
  if (!before || !after) {
    return "Unavailable";
  }
  return before === after ? "Default branch SHA unchanged" : "Default branch SHA changed";
}

function redactSnapshot(snapshot: DashboardSnapshot): DashboardSnapshot {
  return JSON.parse(redactSecrets(JSON.stringify(snapshot))) as DashboardSnapshot;
}

async function loadWorkflowStates(paths: RedlinePaths): Promise<{
  readonly states: WorkflowState[];
  readonly malformed: string[];
}> {
  const names = await listDir(paths.workflows);
  const states: WorkflowState[] = [];
  const malformed: string[] = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name.endsWith("-scan.json") || name.endsWith("-fix.json") || name === "active.json") {
      continue;
    }
    try {
      states.push(await readWorkflowState(join(paths.workflows, name)));
    } catch (error) {
      malformed.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  states.sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  return { states, malformed };
}

async function loadScanArtifacts(paths: RedlinePaths): Promise<ScanReport[]> {
  const names = await listDir(paths.workflows);
  const reports: ScanReport[] = [];
  for (const name of names) {
    if (!name.endsWith("-scan.json")) {
      continue;
    }
    const loaded = await readJson(join(paths.workflows, name));
    const report = loaded ? asScanReport(loaded.value) : null;
    if (report) {
      reports.push(report);
    }
  }
  return reports;
}

interface LoadedFix {
  readonly workflowId: string;
  readonly report: FixAttemptReport;
}

async function loadFixArtifacts(paths: RedlinePaths): Promise<LoadedFix[]> {
  const names = await listDir(paths.workflows);
  const reports: LoadedFix[] = [];
  for (const name of names) {
    if (!name.endsWith("-fix.json")) {
      continue;
    }
    const loaded = await readJson(join(paths.workflows, name));
    const report = loaded ? asFixReport(loaded.value) : null;
    if (report) {
      reports.push({ workflowId: name.slice(0, -"-fix.json".length), report });
    }
  }
  return reports;
}

async function loadRecoveryEvents(paths: RedlinePaths): Promise<DashboardRecoveryEvent[]> {
  const names = await listDir(paths.runs);
  const events: DashboardRecoveryEvent[] = [];
  const interesting = new Set([
    "recovery_decision",
    "recovered",
    "journal_indeterminate",
    "poll_failed",
    "shutdown",
    "runner_start",
    "runner_stop",
  ]);
  for (const name of names) {
    if (!name.endsWith(".jsonl")) {
      continue;
    }
    let raw = "";
    try {
      raw = await readFile(join(paths.runs, name), "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) {
        continue;
      }
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        const event = typeof parsed.event === "string" ? parsed.event : "";
        if (!interesting.has(event)) {
          continue;
        }
        const detail = [parsed.action, parsed.reason, parsed.workflowId, parsed.status]
          .filter((item) => typeof item === "string" && item.length > 0)
          .join(" · ");
        events.push({
          timestamp: typeof parsed.timestamp === "string" ? parsed.timestamp : null,
          event,
          detail: detail || event,
        });
      } catch {
        events.push({
          timestamp: null,
          event: "malformed_log_line",
          detail: `${name} contains a line that is not valid JSON.`,
        });
      }
    }
  }
  events.sort((left, right) => Date.parse(right.timestamp ?? "") - Date.parse(left.timestamp ?? ""));
  return events.slice(0, 20);
}

function latestSuccessfulScan(scans: readonly ScanReport[]): ScanReport | null {
  const successful = scans.filter((scan) => scan.scannerStatus === "success");
  successful.sort((left, right) => Date.parse(right.scannedAt) - Date.parse(left.scannedAt));
  return successful[0] ?? null;
}

function evidenceFixMatches(
  report: FixAttemptReport | null,
  workflowId: string | null | undefined,
  issueKey: string,
): report is FixAttemptReport {
  return Boolean(
    report &&
      workflowId &&
      report.workflowId === workflowId &&
      report.issueKey === issueKey,
  );
}

function fixForIssue(
  issueKey: string,
  current: WorkflowState | null,
  fixes: readonly LoadedFix[],
  states: readonly WorkflowState[],
  evidenceFix: FixAttemptReport | null,
): FixAttemptReport | null {
  if (current?.issueKey === issueKey) {
    const currentFix = fixes.find((item) => item.workflowId === current.workflowId)?.report ?? null;
    if (currentFix?.issueKey === issueKey) {
      return currentFix;
    }
    if (evidenceFixMatches(evidenceFix, current.workflowId, issueKey)) {
      return evidenceFix;
    }
    return null;
  }
  const ranked = [...states].sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  for (const state of ranked) {
    const match = fixes.find((item) => item.workflowId === state.workflowId && item.report.issueKey === issueKey);
    if (match) {
      return match.report;
    }
  }
  return null;
}

function historyFrom(
  scan: ScanReport | null,
  states: readonly WorkflowState[],
  fixes: readonly LoadedFix[],
  proposal: ProposalReport | null,
  current: WorkflowState | null,
  evidenceFix: FixAttemptReport | null,
): DashboardHistoryItem[] {
  const issues = new Map<string, ScannedIssue>();
  for (const issue of scan?.issues ?? []) {
    issues.set(issue.key, issue);
  }
  const keys = new Set<string>([
    ...issues.keys(),
    ...states.map((state) => state.issueKey).filter((key): key is string => Boolean(key)),
    ...fixes.map((fix) => fix.report.issueKey).filter((key): key is string => Boolean(key)),
    ...(proposal?.issueKey ? [proposal.issueKey] : []),
  ]);
  return [...keys].map((issueKey) => {
    const issue = issues.get(issueKey);
    const state = states.find((item) => item.issueKey === issueKey);
    const fix = fixForIssue(issueKey, current, fixes, states, evidenceFix);
    const matchingProposal = proposal?.issueKey === issueKey ? proposal : null;
    return {
      issueKey,
      severity: issue?.severity ?? null,
      filesChanged: fix ? fix.changedFiles : null,
      testResult: testResultLabel(matchingProposal?.testsPassed ?? fix?.testPassed ?? null),
      qualityGate: matchingProposal?.qualityGate ?? null,
      pullRequestUrl: matchingProposal?.pullRequestUrl ?? state?.pullRequestUrl ?? null,
    };
  });
}

export async function loadDashboardSnapshot(options: {
  readonly paths: RedlinePaths;
  readonly stallMs: number;
  readonly refreshMs: number;
}): Promise<DashboardSnapshot> {
  const { paths } = options;
  const decision = await inspectActiveWorkflow(paths, options.stallMs);
  const workflows = await loadWorkflowStates(paths);
  const scanArtifacts = await loadScanArtifacts(paths);
  const fixArtifacts = await loadFixArtifacts(paths);
  const evidenceScan = asScanReport((await readJson(join(paths.evidence, "phase-2b-scan-report.json")))?.value);
  const evidenceFix = asFixReport((await readJson(join(paths.evidence, "phase-2c-fix-report.json")))?.value);
  const evidenceProposal = asProposalReport((await readJson(join(paths.evidence, "phase-2d-proposal-report.json")))?.value);
  const evidenceWorkflowLoaded = await readJson(join(paths.evidence, "phase-2e-workflow-report.json"));

  const scans = [...scanArtifacts];
  if (evidenceScan) {
    const duplicate = scans.some(
      (scan) => scan.scannedAt === evidenceScan.scannedAt && scan.analysisId === evidenceScan.analysisId,
    );
    if (!duplicate) {
      scans.push(evidenceScan);
    }
  }

  const fixes = [...fixArtifacts];

  const current = decision.state ?? workflows.states[0] ?? null;
  const previous = workflows.states.find((state) => state.workflowId !== current?.workflowId) ?? null;
  const malformedActive = decision.action === "needs_human" && decision.state === null && decision.reason !== "No unfinished workflow was found.";
  const latestScan = latestSuccessfulScan(scans);
  const scanDataPresent = scans.length > 0 || workflows.states.some((state) => state.scanStatus !== null);
  const fixDataPresent =
    fixes.length > 0 || workflows.states.some((state) => state.fixStatus !== null);
  const proposalDataPresent =
    evidenceProposal !== null || workflows.states.some((state) => state.proposalStatus !== null);

  const attemptedFixKeys = new Set<string>();
  for (const fix of fixes) {
    if (fix.report.started && fix.report.status !== "no_eligible_issue") {
      attemptedFixKeys.add(fix.report.issueKey ?? `fix-${fix.report.status}`);
    }
  }
  for (const state of workflows.states) {
    if (state.fixStatus === "succeeded" || state.fixStatus === "failed" || state.fixStatus === "rejected") {
      attemptedFixKeys.add(state.issueKey ?? state.workflowId);
    }
  }
  const completedFixKeys = new Set<string>();
  for (const fix of fixes) {
    if (fix.report.status === "succeeded") {
      completedFixKeys.add(fix.report.issueKey ?? "completed-fix");
    }
  }
  for (const state of workflows.states) {
    if (state.fixStatus === "succeeded") {
      completedFixKeys.add(state.issueKey ?? state.workflowId);
    }
  }
  const succeededValidationIds = new Set(
    workflows.states.filter((state) => state.proposalStatus === "succeeded").map((state) => state.workflowId),
  );
  const failedValidationIds = new Set(
    workflows.states
      .filter((state) => state.proposalStatus === "failed" || state.proposalStatus === "rejected")
      .map((state) => state.workflowId),
  );
  if (evidenceProposal?.status === "succeeded") {
    succeededValidationIds.add(evidenceProposal.issueKey ?? "evidence-proposal");
  }
  if (evidenceProposal?.status === "failed" || evidenceProposal?.status === "rejected") {
    failedValidationIds.add(evidenceProposal.issueKey ?? "evidence-proposal");
  }

  const pullRequestUrls = new Set<string>();
  for (const state of workflows.states) {
    if (state.pullRequestUrl) {
      pullRequestUrls.add(state.pullRequestUrl);
    }
  }
  if (evidenceProposal?.pullRequestUrl) {
    pullRequestUrls.add(evidenceProposal.pullRequestUrl);
  }

  const historyItems = historyFrom(latestScan, workflows.states, fixes, evidenceProposal, current, evidenceFix);
  const historyAvailable = latestScan !== null || historyItems.length > 0 || scanDataPresent;
  const recoveryEvents = await loadRecoveryEvents(paths);
  const branchSource = evidenceProposal ?? evidenceFix;
  const secretProbe = redactSecrets(
    JSON.stringify({
      current,
      evidenceProposal,
      recoveryEvents,
    }),
  );
  const secretClean = !/gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|AIza[0-9A-Za-z_-]{20,}|sk-ant-|sqp_[A-Za-z0-9]{8,}/.test(
    secretProbe,
  );

  const snapshot: DashboardSnapshot = {
    generatedAt: new Date().toISOString(),
    refreshMs: options.refreshMs,
    repository: current?.repository ?? evidenceScan?.repository ?? null,
    projectKey: current?.projectKey ?? evidenceScan?.projectKey ?? null,
    overview: {
      workflowStatus: malformedActive ? "malformed" : current?.status ?? "unavailable",
      totalScans: scanDataPresent
        ? available(
            Math.max(
              scans.length,
              workflows.states.filter((state) => state.completedStages.includes("scan") || state.scanStatus !== null).length,
            ),
          )
        : unavailable("No persisted scan report or workflow scan record was found."),
      issuesDiscovered: latestScan
        ? available(latestScan.totalIssues)
        : unavailable("No successful scan report is available."),
      fixesAttempted: fixDataPresent
        ? available(attemptedFixKeys.size)
        : unavailable("No persisted fix report or workflow fix record was found."),
      fixesCompleted: fixDataPresent
        ? available(completedFixKeys.size)
        : unavailable("No persisted fix report or workflow fix record was found."),
      validationsSucceeded: proposalDataPresent
        ? available(succeededValidationIds.size)
        : unavailable("No persisted proposal report or workflow proposal record was found."),
      validationsFailed: proposalDataPresent
        ? available(failedValidationIds.size)
        : unavailable("No persisted proposal report or workflow proposal record was found."),
      pullRequestsCreated: proposalDataPresent
        ? available(pullRequestUrls.size)
        : unavailable("No persisted proposal report or workflow proposal record was found."),
    },
    live: {
      stage: displayStage(current, malformedActive),
      workflowId: current?.workflowId ?? null,
      lastActivityAt: current?.heartbeatAt ?? current?.updatedAt ?? null,
      progress: malformedActive ? "Workflow state could not be read." : progressText(current),
      error: malformedActive
        ? decision.reason
        : current?.failure ?? (evidenceWorkflowLoaded && isRecord(evidenceWorkflowLoaded.value) && evidenceWorkflowLoaded.value.malformed
          ? "The Phase 2E evidence report is malformed."
          : null),
      status: malformedActive ? "malformed" : current?.status ?? "unavailable",
    },
    history: {
      available: historyAvailable,
      reason: historyAvailable ? null : "No issue or fix history is available.",
      items: historyItems,
    },
    recovery: {
      previousStatus: previous?.status ?? null,
      previousWorkflowId: previous?.workflowId ?? null,
      events: recoveryEvents,
      retryAttempts: current?.attempts ?? null,
      humanInterventionRequired: decision.action === "needs_human" || current?.status === "needs_human",
      humanInterventionReason:
        decision.action === "needs_human" || current?.status === "needs_human" ? decision.reason : null,
    },
    safety: {
      defaultBranchProtection: shaProtection(
        branchSource && "defaultBranchShaBefore" in branchSource ? branchSource.defaultBranchShaBefore : null,
        branchSource && "defaultBranchShaAfter" in branchSource ? branchSource.defaultBranchShaAfter : null,
      ),
      autoMerge: "Disabled",
      qualityGateEnforcement: evidenceProposal
        ? evidenceProposal.qualityGate
          ? `Last recorded gate: ${evidenceProposal.qualityGate}`
          : evidenceProposal.status === "no_eligible_issue"
            ? "Not evaluated: no eligible issue"
            : "Unavailable"
        : "Unavailable",
      secretRedaction: secretClean ? "Active" : "Failed",
    },
  };

  return redactSnapshot(snapshot);
}
