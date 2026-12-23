import type { FixAttemptReport } from "./engine.js";

// An allowlist of non-identifying fields. Review before sharing; never export
// the surrounding private report or directory.
export function publicFixSummary(report: FixAttemptReport) {
  const statuses = ["no_eligible_issue", "rejected", "failed", "succeeded"] as const;
  return {
    status: statuses.includes(report.status) ? report.status : "unknown",
    started: report.started === true,
    tests: report.testPassed === true ? "passed" : report.testPassed === false ? "failed" : "not_run",
    changedFileCount: Array.isArray(report.changedFiles) ? report.changedFiles.length : 0,
    toolCallCount: Number.isSafeInteger(report.toolCalls) && report.toolCalls >= 0 ? report.toolCalls : 0,
  };
}
