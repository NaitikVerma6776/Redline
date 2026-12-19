export type QualityGateStatus = "OK" | "WARN" | "ERROR" | "NONE" | string;

export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly type: string;
  readonly component: string;
  readonly message: string;
  readonly status: string;
  readonly line: number | null;
}

export interface SonarIssueSearch {
  readonly total: number;
  readonly issues: readonly SonarIssue[];
}

export interface SonarQualityGate {
  readonly status: QualityGateStatus;
  readonly conditions: readonly {
    readonly status: string;
    readonly metricKey: string;
    readonly actualValue?: string;
    readonly errorThreshold?: string;
  }[];
}

export interface SonarAnalysis {
  readonly key: string;
  readonly date: string;
  readonly revision?: string;
}

export class SonarClientError extends Error {
  readonly status: number;
  readonly path: string;

  constructor(status: number, path: string) {
    super(`SonarQube request failed with HTTP ${status} for ${path}`);
    this.name = "SonarClientError";
    this.status = status;
    this.path = path;
  }
}

export function gateAllowsProposal(status: QualityGateStatus): boolean {
  return status === "OK";
}

export class SonarClient {
  readonly hostUrl: string;
  readonly #token: string;

  constructor(hostUrl: string, token: string) {
    if (!token) {
      throw new Error("SONAR_TOKEN is required for the SonarQube adapter.");
    }
    this.hostUrl = hostUrl.replace(/\/$/, "");
    this.#token = token;
  }

  async validate(): Promise<{ valid: boolean }> {
    return this.get("authentication/validate");
  }

  async searchProjects(organization: string): Promise<{
    paging: { total: number };
    components: readonly { key: string; name: string; revision?: string }[];
  }> {
    return this.get(`projects/search?organization=${encodeURIComponent(organization)}&ps=50`);
  }

  async searchOpenIssues(projectKey: string): Promise<SonarIssueSearch> {
    const payload = await this.get<{
      total: number;
      issues: Array<{
        key: string;
        rule: string;
        severity: string;
        type: string;
        component: string;
        message: string;
        status: string;
        line?: number;
      }>;
    }>(
      `issues/search?componentKeys=${encodeURIComponent(projectKey)}&resolved=false&ps=50`,
    );
    return {
      total: payload.total,
      issues: payload.issues.map((issue) => ({
        key: issue.key,
        rule: issue.rule,
        severity: issue.severity,
        type: issue.type,
        component: issue.component,
        message: issue.message,
        status: issue.status,
        line: issue.line ?? null,
      })),
    };
  }

  async qualityGate(
    projectKey: string,
    options: { branch?: string; pullRequest?: string } = {},
  ): Promise<SonarQualityGate> {
    const params = new URLSearchParams({ projectKey });
    if (options.branch) {
      params.set("branch", options.branch);
    }
    if (options.pullRequest) {
      params.set("pullRequest", options.pullRequest);
    }
    const payload = await this.get<{
      projectStatus: {
        status: string;
        conditions?: Array<{
          status: string;
          metricKey: string;
          actualValue?: string;
          errorThreshold?: string;
        }>;
      };
    }>(`qualitygates/project_status?${params.toString()}`);
    return {
      status: payload.projectStatus.status,
      conditions: payload.projectStatus.conditions ?? [],
    };
  }

  async analyses(projectKey: string): Promise<readonly SonarAnalysis[]> {
    const payload = await this.get<{
      analyses: Array<{ key: string; date: string; revision?: string }>;
    }>(`project_analyses/search?project=${encodeURIComponent(projectKey)}&ps=10`);
    return payload.analyses.map((analysis) => ({
      key: analysis.key,
      date: analysis.date,
      ...(analysis.revision ? { revision: analysis.revision } : {}),
    }));
  }

  private async get<T>(path: string): Promise<T> {
    const response = await fetch(`${this.hostUrl}/api/${path}`, {
      headers: { Authorization: `Bearer ${this.#token}` },
    });
    if (!response.ok) {
      throw new SonarClientError(response.status, path.split("?")[0] ?? path);
    }
    return (await response.json()) as T;
  }
}
