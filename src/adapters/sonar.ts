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

export interface SonarIssuePage {
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly issues: readonly unknown[];
}

export interface SonarHotspotPage {
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly hotspots: readonly unknown[];
}

export type SonarFetch = (input: string, init?: RequestInit) => Promise<Response>;

export class SonarClient {
  readonly hostUrl: string;
  readonly #token: string;
  readonly #fetch: SonarFetch;

  constructor(hostUrl: string, token: string, fetchImpl: SonarFetch = fetch) {
    if (!token) {
      throw new Error("SONAR_TOKEN is required for the SonarQube adapter.");
    }
    this.hostUrl = hostUrl.replace(/\/$/, "");
    this.#token = token;
    this.#fetch = fetchImpl;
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
    const page = await this.searchOpenIssuesPage(projectKey, 1, 50);
    return {
      total: page.total,
      issues: page.issues.map((issue) => parseIssueRecord(issue)),
    };
  }

  async searchOpenIssuesPage(projectKey: string, page: number, pageSize: number): Promise<SonarIssuePage> {
    const payload = await this.get<Record<string, unknown>>(
      `issues/search?componentKeys=${encodeURIComponent(projectKey)}&resolved=false&ps=${pageSize}&p=${page}`,
    );
    return readIssuePage(payload, page, pageSize);
  }

  async searchAllOpenIssues(projectKey: string, pageSize = 100): Promise<SonarIssueSearch> {
    const issues: SonarIssue[] = [];
    let page = 1;
    let total = 0;
    while (true) {
      const result = await this.searchOpenIssuesPage(projectKey, page, pageSize);
      total = result.total;
      for (const raw of result.issues) {
        issues.push(parseIssueRecord(raw));
      }
      if (result.issues.length === 0 || issues.length >= total) {
        break;
      }
      page += 1;
      if (page > 100) {
        throw new Error("SonarQube issue pagination exceeded 100 pages.");
      }
    }
    return { total, issues };
  }

  async searchOpenHotspotsPage(projectKey: string, page: number, pageSize: number): Promise<SonarHotspotPage> {
    const payload = await this.get<Record<string, unknown>>(
      `hotspots/search?projectKey=${encodeURIComponent(projectKey)}&status=TO_REVIEW&ps=${pageSize}&p=${page}`,
    );
    return readHotspotPage(payload, page, pageSize);
  }

  async searchAllOpenHotspots(projectKey: string, pageSize = 100): Promise<{
    total: number;
    hotspots: readonly unknown[];
  }> {
    const hotspots: unknown[] = [];
    let page = 1;
    let total = 0;
    while (true) {
      const result = await this.searchOpenHotspotsPage(projectKey, page, pageSize);
      total = result.total;
      hotspots.push(...result.hotspots);
      if (result.hotspots.length === 0 || hotspots.length >= total) {
        break;
      }
      page += 1;
      if (page > 100) {
        throw new Error("SonarQube hotspot pagination exceeded 100 pages.");
      }
    }
    return { total, hotspots };
  }

  async qualityGate(
    projectKey: string,
    options: { branch?: string; pullRequest?: string; analysisId?: string } = {},
  ): Promise<SonarQualityGate> {
    const params = new URLSearchParams(options.analysisId ? { analysisId: options.analysisId } : { projectKey });
    if (!options.analysisId && options.branch) {
      params.set("branch", options.branch);
    }
    if (!options.analysisId && options.pullRequest) {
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
    if (!payload.projectStatus || typeof payload.projectStatus.status !== "string") {
      throw new Error("Invalid SonarQube quality gate response.");
    }
    return {
      status: payload.projectStatus.status,
      conditions: payload.projectStatus.conditions ?? [],
    };
  }

  async analyses(
    projectKey: string,
    options: { branch?: string; pullRequest?: string } = {},
  ): Promise<readonly SonarAnalysis[]> {
    const params = new URLSearchParams({ project: projectKey, ps: "10" });
    if (options.branch) {
      params.set("branch", options.branch);
    }
    if (options.pullRequest) {
      params.set("pullRequest", options.pullRequest);
    }
    const payload = await this.get<{
      analyses: Array<{ key: string; date: string; revision?: string }>;
    }>(`project_analyses/search?${params.toString()}`);
    return payload.analyses.map((analysis) => ({
      key: analysis.key,
      date: analysis.date,
      ...(analysis.revision ? { revision: analysis.revision } : {}),
    }));
  }

  async searchScopedOpenIssues(
    projectKey: string,
    options: { branch?: string; pullRequest?: string; severities?: string } = {},
  ): Promise<SonarIssueSearch> {
    const issues: SonarIssue[] = [];
    const keys = new Set<string>();
    let page = 1;
    let total = 0;
    while (true) {
      const params = new URLSearchParams({
        componentKeys: projectKey,
        resolved: "false",
        ps: "100",
        p: String(page),
      });
      if (options.branch) {
        params.set("branch", options.branch);
      }
      if (options.pullRequest) {
        params.set("pullRequest", options.pullRequest);
      }
      if (options.severities) {
        params.set("severities", options.severities);
      }
      const payload = await this.get<Record<string, unknown>>(`issues/search?${params.toString()}`);
      const parsed = readIssuePage(payload, page, 100);
      if (page > 1 && total !== parsed.total) {
        throw new Error("SonarQube branch issues changed during pagination.");
      }
      total = parsed.total;
      for (const raw of parsed.issues) {
        const issue = parseIssueRecord(raw);
        if (keys.has(issue.key)) throw new Error("Duplicate SonarQube branch issue.");
        keys.add(issue.key);
        issues.push(issue);
      }
      if (issues.length > total || (parsed.issues.length === 0 && issues.length < total)) {
        throw new Error("Incomplete SonarQube branch issue response.");
      }
      if (parsed.issues.length === 0 || issues.length >= total) {
        break;
      }
      page += 1;
      if (page > 100) {
        throw new Error("SonarQube issue pagination exceeded 100 pages.");
      }
    }
    return { total, issues };
  }

  async findIssue(issueKey: string): Promise<SonarIssue | null> {
    const payload = await this.get<Record<string, unknown>>(
      `issues/search?issues=${encodeURIComponent(issueKey)}&ps=1`,
    );
    const page = readIssuePage(payload, 1, 1);
    if (page.issues.length === 0) {
      return null;
    }
    return parseIssueRecord(page.issues[0]);
  }

  private async get<T>(path: string): Promise<T> {
    const response = await this.#fetch(`${this.hostUrl}/api/${path}`, {
      headers: { Authorization: `Bearer ${this.#token}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      throw new SonarClientError(response.status, path.split("?")[0] ?? path);
    }
    return (await response.json()) as T;
  }
}

function readTotal(payload: Record<string, unknown>): number | null {
  if (typeof payload.total === "number" && Number.isSafeInteger(payload.total) && payload.total >= 0) {
    return payload.total;
  }
  const paging = payload.paging;
  if (paging && typeof paging === "object" && Number.isSafeInteger((paging as { total?: unknown }).total) &&
      (paging as { total: number }).total >= 0) {
    return (paging as { total: number }).total;
  }
  return null;
}

function readIssuePage(payload: Record<string, unknown>, page: number, pageSize: number): SonarIssuePage {
  const total = readTotal(payload);
  if (total === null || !Array.isArray(payload.issues)) {
    throw new Error("Invalid SonarQube issue search response.");
  }
  return {
    total,
    page,
    pageSize,
    issues: payload.issues,
  };
}

function readHotspotPage(payload: Record<string, unknown>, page: number, pageSize: number): SonarHotspotPage {
  const total = readTotal(payload);
  if (total === null || !Array.isArray(payload.hotspots)) {
    throw new Error("Invalid SonarQube hotspot search response.");
  }
  return {
    total,
    page,
    pageSize,
    hotspots: payload.hotspots,
  };
}

function parseIssueRecord(raw: unknown): SonarIssue {
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid SonarQube issue record.");
  }
  const issue = raw as Record<string, unknown>;
  if (
    typeof issue.key !== "string" ||
    typeof issue.rule !== "string" ||
    typeof issue.severity !== "string" ||
    typeof issue.type !== "string" ||
    typeof issue.component !== "string" ||
    typeof issue.message !== "string" ||
    typeof issue.status !== "string"
  ) {
    throw new Error("Invalid SonarQube issue record.");
  }
  return {
    key: issue.key,
    rule: issue.rule,
    severity: issue.severity,
    type: issue.type,
    component: issue.component,
    message: issue.message,
    status: issue.status,
    line: typeof issue.line === "number" ? issue.line : null,
  };
}
