import assert from "node:assert/strict";
import { test } from "node:test";
import { SonarClient } from "../src/adapters/sonar.js";
import { loadConfig, loadDotEnv, loadWindowsUserSecrets } from "../src/config.js";
import { redlinePaths } from "../src/paths.js";
import {
  classifyType,
  dedupeByKey,
  parseAndTriageIssue,
  priorityScore,
  sortByPriority,
} from "../src/scan/parse.js";
import { assertProductionScanTarget, scanProductionProject, writeScanReport } from "../src/scan/scanner.js";
import type { ScannedIssue } from "../src/scan/types.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function issue(overrides: Record<string, unknown> = {}) {
  return {
    key: "AaIssue1",
    rule: "javascript:S1764",
    severity: "MAJOR",
    type: "BUG",
    component: "NaitikVerma6776_nightshift:src/sample.js",
    message: "Correct one of the identical sub-expressions.",
    status: "OPEN",
    line: 2,
    ...overrides,
  };
}

function clientWith(handler: (url: string) => unknown): SonarClient {
  return new SonarClient("https://sonarcloud.io", "test-token", async (input) => {
    const url = String(input);
    return jsonResponse(handler(url));
  });
}

test("valid issue parsing preserves genuine Sonar fields", () => {
  const parsed = parseAndTriageIssue(issue(), "NaitikVerma6776_nightshift");
  assert.equal(parsed.key, "AaIssue1");
  assert.equal(parsed.rule, "javascript:S1764");
  assert.equal(parsed.severity, "MAJOR");
  assert.equal(parsed.type, "BUG");
  assert.equal(parsed.component, "NaitikVerma6776_nightshift:src/sample.js");
  assert.equal(parsed.filePath, "src/sample.js");
  assert.equal(parsed.line, 2);
  assert.equal(parsed.message, "Correct one of the identical sub-expressions.");
  assert.equal(parsed.eligibleForPhase2C, true);
});

test("scanner paginates issue search until the reported total is collected", async () => {
  const pages: number[] = [];
  const client = clientWith((url) => {
    if (url.includes("/analyses/search") || url.includes("project_analyses/search")) {
      return { analyses: [{ key: "analysis-1", date: "2026-12-19T00:00:00+0000" }] };
    }
    if (url.includes("hotspots/search")) {
      return { paging: { total: 0 }, hotspots: [] };
    }
    const page = Number(new URL(url).searchParams.get("p"));
    pages.push(page);
    if (page === 1) {
      return { total: 3, issues: [issue({ key: "A" }), issue({ key: "B" })] };
    }
    return { total: 3, issues: [issue({ key: "C", severity: "MINOR" })] };
  });
  const report = await scanProductionProject(loadConfig(), client);
  assert.deepEqual(pages, [1, 2]);
  assert.equal(report.scannerStatus, "success");
  assert.equal(report.totalIssues, 3);
  assert.deepEqual(
    report.issues.map((item) => item.key),
    ["A", "B", "C"],
  );
});

test("duplicate issue keys are removed", () => {
  const first = parseAndTriageIssue(issue({ key: "DUP" }), "NaitikVerma6776_nightshift");
  const second = parseAndTriageIssue(issue({ key: "DUP", message: "again" }), "NaitikVerma6776_nightshift");
  const unique = dedupeByKey([first, second]);
  assert.equal(unique.length, 1);
  assert.equal(unique[0]?.key, "DUP");
});

test("severity and type classification", () => {
  assert.equal(classifyType("BUG"), "BUG");
  assert.equal(classifyType("VULNERABILITY"), "VULNERABILITY");
  assert.equal(classifyType("CODE_SMELL"), "CODE_SMELL");
  assert.equal(classifyType("SECURITY_HOTSPOT"), "SECURITY_HOTSPOT");
  assert.equal(classifyType("OTHER"), "UNKNOWN");
  assert.ok(priorityScore("BUG", "BLOCKER") > priorityScore("BUG", "MAJOR"));
  assert.ok(priorityScore("VULNERABILITY", "MAJOR") > priorityScore("CODE_SMELL", "BLOCKER"));
});

test("issues are prioritised by type and severity", () => {
  const smell = parseAndTriageIssue(
    issue({ key: "smell", type: "CODE_SMELL", severity: "BLOCKER" }),
    "NaitikVerma6776_nightshift",
  );
  const bug = parseAndTriageIssue(
    issue({ key: "bug", type: "BUG", severity: "MAJOR" }),
    "NaitikVerma6776_nightshift",
  );
  const ordered = sortByPriority([smell, bug]);
  assert.deepEqual(
    ordered.map((item) => item.key),
    ["bug", "smell"],
  );
});

test("unsupported and risky issues require manual review", () => {
  const unknown = parseAndTriageIssue(issue({ type: "OTHER" }), "NaitikVerma6776_nightshift");
  const vulnerability = parseAndTriageIssue(
    issue({ key: "vuln", type: "VULNERABILITY" }),
    "NaitikVerma6776_nightshift",
  );
  assert.equal(unknown.manualReview, true);
  assert.equal(unknown.eligibleForPhase2C, false);
  assert.equal(vulnerability.manualReview, true);
  assert.equal(vulnerability.eligibleForPhase2C, false);
});

test("invalid API responses fail the scan", async () => {
  const client = clientWith((url) => {
    if (url.includes("project_analyses/search")) {
      return { analyses: [] };
    }
    if (url.includes("hotspots/search")) {
      return { paging: { total: 0 }, hotspots: [] };
    }
    return { unexpected: true };
  });
  const report = await scanProductionProject(loadConfig(), client);
  assert.equal(report.scannerStatus, "failed");
  assert.equal(report.totalIssues, 0);
  assert.match(report.error ?? "", /Invalid SonarQube issue search response/);
});

test("an empty issue list is a successful scan", async () => {
  const client = clientWith((url) => {
    if (url.includes("project_analyses/search")) {
      return { analyses: [{ key: "analysis-empty", date: "2026-12-19T00:00:00+0000" }] };
    }
    if (url.includes("hotspots/search")) {
      return { paging: { pageIndex: 1, pageSize: 100, total: 0 }, hotspots: [] };
    }
    return { total: 0, issues: [] };
  });
  const report = await scanProductionProject(loadConfig(), client);
  assert.equal(report.scannerStatus, "success");
  assert.equal(report.totalIssues, 0);
  assert.deepEqual(report.issues, []);
  assert.deepEqual(report.manualReview, []);
  assert.equal(report.eligibleForPhase2C, false);
  assert.equal(report.analysisId, "analysis-empty");
});

test("production project protection refuses the disposable Sonar project", () => {
  const config = loadConfig();
  assert.throws(
    () =>
      assertProductionScanTarget({
        ...config,
        sonarProjectKey: "NaitikVerma6776_redline-phase15-sonar",
      }),
    /disposable Phase 1.5 Sonar project|nightshift production project/,
  );
});

test("live read-only scan of nightshift records the genuine issue count", async () => {
  await loadDotEnv(process.cwd());
  await loadWindowsUserSecrets();
  const config = loadConfig();
  const client = new SonarClient(config.sonarHostUrl, config.sonarToken);
  const report = await scanProductionProject(config, client);
  await writeScanReport(redlinePaths(process.cwd()), report);

  assert.equal(report.projectKey, "NaitikVerma6776_nightshift");
  assert.equal(report.repository, "NaitikVerma6776/nightshift");
  assert.equal(report.scannerStatus, "success");
  assert.equal(typeof report.totalIssues, "number");
  assert.equal(JSON.stringify(report).includes(config.sonarToken), false);
  if (report.totalIssues === 0) {
    assert.deepEqual(report.issues, []);
    assert.equal(report.eligibleForPhase2C, false);
  }
  for (const item of report.issues as ScannedIssue[]) {
    assert.ok(item.key.length > 0);
  }
});
