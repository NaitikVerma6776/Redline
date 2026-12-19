export interface ProposalReport {
  readonly started: boolean;
  readonly status: "no_eligible_issue" | "rejected" | "failed" | "succeeded";
  readonly reason: string;
  readonly issueKey: string | null;
  readonly branch: string | null;
  readonly commitSha: string | null;
  readonly analysisId: string | null;
  readonly qualityGate: string | null;
  readonly issueResolved: boolean | null;
  readonly newBlockingIssues: readonly string[];
  readonly testsPassed: boolean | null;
  readonly githubWriteAccess: boolean | null;
  readonly pullRequestUrl: string | null;
  readonly pullRequestCreated: boolean;
  readonly defaultBranchShaBefore: string;
  readonly defaultBranchShaAfter: string;
  readonly mocked: boolean;
}
