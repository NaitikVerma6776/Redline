import { isIssueKey } from "./identifiers.js";
import type { IssueCategory, ScannedIssue } from "./types.js";

const KNOWN_TYPES = new Set(["BUG", "VULNERABILITY", "CODE_SMELL"]);
const KNOWN_SEVERITIES = new Set(["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"]);
const OPEN_STATUSES = new Set(["OPEN", "CONFIRMED", "REOPENED", "TO_REVIEW"]);

const TYPE_WEIGHT: Record<IssueCategory, number> = {
  VULNERABILITY: 400,
  BUG: 300,
  SECURITY_HOTSPOT: 200,
  CODE_SMELL: 100,
  UNKNOWN: 0,
};

const SEVERITY_WEIGHT: Record<string, number> = {
  BLOCKER: 50,
  CRITICAL: 40,
  MAJOR: 30,
  MINOR: 20,
  INFO: 10,
  HIGH: 40,
  MEDIUM: 30,
  LOW: 20,
};

export function filePathFromComponent(component: string, projectKey: string): string | null {
  const prefix = `${projectKey}:`;
  if (!component.startsWith(prefix)) {
    return component.includes(":") ? component.slice(component.indexOf(":") + 1) : null;
  }
  const path = component.slice(prefix.length);
  return path.length > 0 ? path : null;
}

export function classifyType(type: string): IssueCategory {
  if (type === "BUG" || type === "VULNERABILITY" || type === "CODE_SMELL" || type === "SECURITY_HOTSPOT") {
    return type;
  }
  return "UNKNOWN";
}

export function priorityScore(category: IssueCategory, severity: string): number {
  return TYPE_WEIGHT[category] + (SEVERITY_WEIGHT[severity] ?? 0);
}

function asRecord(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
}

function review(
  partial: Omit<ScannedIssue, "priority" | "manualReview" | "reviewReason" | "eligibleForPhase2C">,
  reason: string,
): ScannedIssue {
  return {
    ...partial,
    priority: priorityScore(partial.category, partial.severity),
    manualReview: true,
    reviewReason: reason,
    eligibleForPhase2C: false,
  };
}

export function parseAndTriageIssue(raw: unknown, projectKey: string): ScannedIssue {
  const issue = asRecord(raw);
  if (!issue) {
    return review(
      {
        key: "",
        rule: "",
        severity: "",
        type: "",
        category: "UNKNOWN",
        component: "",
        filePath: null,
        line: null,
        message: "",
        status: "",
      },
      "Issue record is not an object.",
    );
  }

  const key = typeof issue.key === "string" ? issue.key : "";
  const rule = typeof issue.rule === "string" ? issue.rule : "";
  const severity = typeof issue.severity === "string" ? issue.severity : "";
  const type = typeof issue.type === "string" ? issue.type : "";
  const component = typeof issue.component === "string" ? issue.component : "";
  const message = typeof issue.message === "string" ? issue.message : "";
  const status = typeof issue.status === "string" ? issue.status : "";
  const category = classifyType(type);
  const filePath = component ? filePathFromComponent(component, projectKey) : null;
  const line = typeof issue.line === "number" ? issue.line : null;
  const base = { key, rule, severity, type, category, component, filePath, line, message, status };

  if (!isIssueKey(key)) return review(base, "Issue identifier is invalid.");
  if (!key || !rule || !severity || !type || !component || !message || !status) {
    return review(base, "Issue record is missing a required field.");
  }
  if (!KNOWN_TYPES.has(type)) {
    return review(base, `Unsupported issue type ${type}.`);
  }
  if (!KNOWN_SEVERITIES.has(severity)) {
    return review(base, `Unsupported severity ${severity}.`);
  }
  if (!OPEN_STATUSES.has(status)) {
    return review(base, `Issue status ${status} is not an open status.`);
  }
  if (!filePath) {
    return review(base, "Issue component does not identify a file path.");
  }
  if (category === "VULNERABILITY") {
    return review(base, "Vulnerabilities require manual review before any fix.");
  }

  return {
    ...base,
    priority: priorityScore(category, severity),
    manualReview: false,
    reviewReason: null,
    eligibleForPhase2C: category === "BUG" || category === "CODE_SMELL",
  };
}

export function parseAndTriageHotspot(raw: unknown, projectKey: string): ScannedIssue {
  const hotspot = asRecord(raw);
  if (!hotspot) {
    return review(
      {
        key: "",
        rule: "",
        severity: "",
        type: "SECURITY_HOTSPOT",
        category: "SECURITY_HOTSPOT",
        component: "",
        filePath: null,
        line: null,
        message: "",
        status: "",
      },
      "Hotspot record is not an object.",
    );
  }

  const key = typeof hotspot.key === "string" ? hotspot.key : "";
  const rule = typeof hotspot.ruleKey === "string" ? hotspot.ruleKey : typeof hotspot.securityCategory === "string" ? hotspot.securityCategory : "";
  const severity =
    typeof hotspot.vulnerabilityProbability === "string"
      ? hotspot.vulnerabilityProbability
      : typeof hotspot.severity === "string"
        ? hotspot.severity
        : "";
  const component = typeof hotspot.component === "string" ? hotspot.component : "";
  const message = typeof hotspot.message === "string" ? hotspot.message : "";
  const status = typeof hotspot.status === "string" ? hotspot.status : "";
  const filePath = component ? filePathFromComponent(component, projectKey) : null;
  const line = typeof hotspot.line === "number" ? hotspot.line : null;
  const base = {
    key,
    rule,
    severity,
    type: "SECURITY_HOTSPOT",
    category: "SECURITY_HOTSPOT" as const,
    component,
    filePath,
    line,
    message,
    status,
  };

  if (!key || !component || !message || !status) {
    return review(base, "Hotspot record is missing a required field.");
  }
  return review(base, "Security hotspots require manual review before any fix.");
}

export function dedupeByKey(issues: readonly ScannedIssue[]): ScannedIssue[] {
  const seen = new Set<string>();
  const unique: ScannedIssue[] = [];
  for (const issue of issues) {
    const identity = issue.key || `${issue.component}:${issue.rule}:${issue.line ?? ""}`;
    if (seen.has(identity)) {
      continue;
    }
    seen.add(identity);
    unique.push(issue);
  }
  return unique;
}

export function sortByPriority(issues: readonly ScannedIssue[]): ScannedIssue[] {
  return [...issues].sort((left, right) => {
    if (right.priority !== left.priority) {
      return right.priority - left.priority;
    }
    return left.key.localeCompare(right.key);
  });
}
