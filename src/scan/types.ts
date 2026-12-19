export type IssueCategory = "BUG" | "VULNERABILITY" | "CODE_SMELL" | "SECURITY_HOTSPOT" | "UNKNOWN";

export interface ScannedIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly type: string;
  readonly category: IssueCategory;
  readonly component: string;
  readonly filePath: string | null;
  readonly line: number | null;
  readonly message: string;
  readonly status: string;
  readonly priority: number;
  readonly manualReview: boolean;
  readonly reviewReason: string | null;
  readonly eligibleForPhase2C: boolean;
}

export interface ScanReport {
  readonly repository: string;
  readonly projectKey: string;
  readonly analysisId: string | null;
  readonly scannedAt: string;
  readonly totalIssues: number;
  readonly countsByType: Record<string, number>;
  readonly countsBySeverity: Record<string, number>;
  readonly issues: readonly ScannedIssue[];
  readonly manualReview: readonly ScannedIssue[];
  readonly scannerStatus: "success" | "failed";
  readonly eligibleForPhase2C: boolean;
  readonly error: string | null;
}
