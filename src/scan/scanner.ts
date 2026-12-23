import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SonarClient } from "../adapters/sonar.js";
import {
  NIGHTSHIFT_SONAR_PROJECT_KEY,
  intendedRepository,
  type RedlineConfig,
} from "../config.js";
import { redactSecrets, serializeRedactedJson } from "../log.js";
import type { RedlinePaths } from "../paths.js";
import {
  dedupeByKey,
  parseAndTriageHotspot,
  parseAndTriageIssue,
  sortByPriority,
} from "./parse.js";
import type { ScanReport, ScannedIssue } from "./types.js";

const DISPOSABLE_SONAR_PROJECTS = new Set(["NaitikVerma6776_redline-phase15-sonar"]);

export function assertProductionScanTarget(config: RedlineConfig): void {
  if (DISPOSABLE_SONAR_PROJECTS.has(config.sonarProjectKey)) {
    throw new Error(
      `Refusing disposable Phase 1.5 Sonar project ${config.sonarProjectKey} as the Redline production target.`,
    );
  }
  if (config.githubRepo !== "nightshift" || config.sonarProjectKey !== NIGHTSHIFT_SONAR_PROJECT_KEY) {
    throw new Error("Phase 2B scanning is limited to the nightshift production project.");
  }
}

function countBy(issues: readonly ScannedIssue[], field: "category" | "severity"): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const issue of issues) {
    const key = issue[field] || "UNKNOWN";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

async function collectPages(
  readPage: (page: number) => Promise<{ total: number; items: readonly unknown[] }>,
): Promise<{ total: number; items: unknown[] }> {
  const items: unknown[] = [];
  let page = 1;
  let total = 0;
  while (true) {
    const result = await readPage(page);
    total = result.total;
    items.push(...result.items);
    if (result.items.length === 0 || items.length >= total) {
      break;
    }
    page += 1;
    if (page > 100) {
      throw new Error("SonarQube pagination exceeded 100 pages.");
    }
  }
  return { total, items };
}

export async function scanProductionProject(
  config: RedlineConfig,
  client: SonarClient,
): Promise<ScanReport> {
  assertProductionScanTarget(config);
  const scannedAt = new Date().toISOString();
  const repository = intendedRepository(config);

  try {
    const analyses = await client.analyses(config.sonarProjectKey);
    const issuePages = await collectPages(async (page) => {
      const result = await client.searchOpenIssuesPage(config.sonarProjectKey, page, 100);
      return { total: result.total, items: result.issues };
    });
    const hotspotPages = await collectPages(async (page) => {
      const result = await client.searchOpenHotspotsPage(config.sonarProjectKey, page, 100);
      return { total: result.total, items: result.hotspots };
    });

    const parsed = [
      ...issuePages.items.map((item) => parseAndTriageIssue(item, config.sonarProjectKey)),
      ...hotspotPages.items.map((item) => parseAndTriageHotspot(item, config.sonarProjectKey)),
    ];
    const issues = sortByPriority(dedupeByKey(parsed));
    const manualReview = issues.filter((issue) => issue.manualReview);

    return {
      repository,
      projectKey: config.sonarProjectKey,
      analysisId: analyses[0]?.key ?? null,
      scannedAt,
      totalIssues: issues.length,
      countsByType: countBy(issues, "category"),
      countsBySeverity: countBy(issues, "severity"),
      issues,
      manualReview,
      scannerStatus: "success",
      eligibleForPhase2C: issues.some((issue) => issue.eligibleForPhase2C),
      error: null,
    };
  } catch (error) {
    return {
      repository,
      projectKey: config.sonarProjectKey,
      analysisId: null,
      scannedAt,
      totalIssues: 0,
      countsByType: {},
      countsBySeverity: {},
      issues: [],
      manualReview: [],
      scannerStatus: "failed",
      eligibleForPhase2C: false,
      error: redactSecrets(error instanceof Error ? error.message : String(error)),
    };
  }
}

export async function writeScanReport(paths: RedlinePaths, report: ScanReport): Promise<string> {
  await mkdir(paths.evidence, { recursive: true });
  const filePath = join(paths.evidence, "phase-2b-scan-report.json");
  await writeFile(filePath, `${serializeRedactedJson(report)}\n`, { encoding: "utf8", mode: 0o600 });
  return filePath;
}
