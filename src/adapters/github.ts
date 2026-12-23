import { githubCliEnvironment, runCommand } from "./process.js";
import { redactSecrets } from "../log.js";

export interface GitHubRepository {
  readonly fullName: string;
  readonly private: boolean;
  readonly defaultBranch: string;
  readonly size: number;
  readonly empty: boolean;
  readonly htmlUrl: string;
}

export interface GitHubPullRequest {
  readonly number: number;
  readonly state: string;
  readonly merged: boolean;
  readonly htmlUrl: string;
  readonly headRef: string;
  readonly headSha: string;
  readonly baseRef: string;
}

export interface GitHubPullRequestCreation {
  readonly pullRequest: GitHubPullRequest;
  readonly created: boolean;
}

export interface GitHubWriteAccess {
  readonly writable: boolean;
  readonly permission: string;
}

export interface GitHubCommitCheckRun {
  readonly name: string;
  readonly headSha: string;
  readonly checkSuiteHeadSha: string;
  readonly status: string;
  readonly conclusion: string | null;
}

export interface GitHubCommitStatus {
  readonly context: string;
  readonly sha: string;
  readonly state: string;
}

export interface GitHubCommitCheckSnapshot {
  readonly repository: string;
  readonly sha: string;
  readonly checkRuns: readonly GitHubCommitCheckRun[];
  readonly statuses: readonly GitHubCommitStatus[];
}

export class GitHubClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubClientError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function assertNotMergeRequest(method: string, path: string): void {
  const normalized = path.replace(/^\//, "").toLowerCase();
  if (normalized.includes("/merge") || normalized.endsWith("/merge")) {
    throw new GitHubClientError("Redline never merges pull requests.");
  }
  if (method.toUpperCase() === "PUT" && normalized.includes("/pulls/")) {
    throw new GitHubClientError("Redline never merges pull requests.");
  }
}

export class GitHubClient {
  readonly #token: string;
  readonly #fetcher: typeof fetch | null;

  constructor(token = "", fetcher?: typeof fetch) {
    this.#token = token;
    this.#fetcher = fetcher ?? null;
  }

  async getRepository(owner: string, repo: string): Promise<GitHubRepository> {
    const payload = await this.request<{
      full_name: string;
      private: boolean;
      default_branch: string;
      size: number;
      html_url: string;
    }>("GET", `repos/${owner}/${repo}`);
    return {
      fullName: payload.full_name,
      private: payload.private,
      defaultBranch: payload.default_branch,
      size: payload.size,
      empty: payload.size === 0,
      htmlUrl: payload.html_url,
    };
  }

  async listOpenPullRequests(owner: string, repo: string): Promise<readonly GitHubPullRequest[]> {
    const pulls: GitHubPullRequest[] = [];
    for (let page = 1; page <= 100; page += 1) {
      const payload = await this.request<unknown>(
        "GET",
        `repos/${owner}/${repo}/pulls?state=open&per_page=100&page=${page}`,
      );
      if (!Array.isArray(payload)) {
        throw new GitHubClientError("GitHub pull-request lookup returned an invalid response.");
      }
      for (const value of payload as unknown[]) {
        const head = isRecord(value) ? value.head : null;
        const base = isRecord(value) ? value.base : null;
        if (
          !isRecord(value) ||
          typeof value.number !== "number" ||
          !Number.isSafeInteger(value.number) ||
          value.number <= 0 ||
          value.state !== "open" ||
          value.merged_at !== null ||
          typeof value.html_url !== "string" ||
          !value.html_url.trim() ||
          !isRecord(head) ||
          typeof head.ref !== "string" ||
          !head.ref.trim() ||
          typeof head.sha !== "string" ||
          !/^[0-9a-f]{40}$/i.test(head.sha) ||
          !isRecord(base) ||
          typeof base.ref !== "string" ||
          !base.ref.trim()
        ) {
          throw new GitHubClientError("GitHub pull-request lookup returned an incomplete record.");
        }
        pulls.push({
          number: value.number,
          state: value.state,
          merged: value.merged_at !== null,
          htmlUrl: value.html_url,
          headRef: head.ref,
          headSha: head.sha.toLowerCase(),
          baseRef: base.ref,
        });
      }
      if (payload.length < 100) {
        return pulls;
      }
    }
    throw new GitHubClientError("GitHub pull-request lookup exceeded the verification page limit.");
  }

  async findOpenPullRequest(
    owner: string,
    repo: string,
    headBranch: string,
  ): Promise<GitHubPullRequest | undefined> {
    const pulls = await this.listOpenPullRequests(owner, repo);
    return pulls.find((pull) => pull.headRef === headBranch);
  }

  async verifyWriteAccess(owner: string, repo: string): Promise<GitHubWriteAccess> {
    const payload = await this.request<{
      permissions?: { admin?: boolean; push?: boolean; maintain?: boolean };
    }>("GET", `repos/${owner}/${repo}`);
    const permissions = payload.permissions;
    if (!permissions) {
      return { writable: false, permission: "unknown" };
    }
    if (permissions.admin) {
      return { writable: true, permission: "admin" };
    }
    if (permissions.maintain) {
      return { writable: true, permission: "maintain" };
    }
    if (permissions.push) {
      return { writable: true, permission: "push" };
    }
    return { writable: false, permission: "read" };
  }

  async getCommitChecks(owner: string, repo: string, sha: string, signal?: AbortSignal): Promise<GitHubCommitCheckSnapshot> {
    if (!/^[0-9a-f]{40}$/i.test(sha)) {
      throw new GitHubClientError("Refusing to read checks for an invalid commit SHA.");
    }
    const expectedRepository = `${owner}/${repo}`.toLowerCase();
    const repositoryPayload = await this.request<{ full_name: string }>(
      "GET", `repos/${owner}/${repo}`, undefined, signal,
    );
    const repository = { fullName: repositoryPayload.full_name };
    if (repository.fullName.toLowerCase() !== expectedRepository) {
      throw new GitHubClientError("GitHub returned a different repository for commit checks.");
    }

    const checkRuns: GitHubCommitCheckRun[] = [];
    let expectedTotal: number | null = null;
    for (let page = 1; page <= 100; page += 1) {
      const payload = await this.request<unknown>(
        "GET",
        `repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`,
        undefined,
        signal,
      );
      if (!isRecord(payload) || !Number.isSafeInteger(payload.total_count) ||
          !Array.isArray(payload.check_runs) || payload.check_runs.length > 100) {
        throw new GitHubClientError("GitHub returned an incomplete check-run page.");
      }
      const total = payload.total_count as number;
      if (total < 0 || (expectedTotal !== null && total !== expectedTotal)) {
        throw new GitHubClientError("GitHub check-run pagination changed during retrieval.");
      }
      expectedTotal = total;
      for (const item of payload.check_runs) {
        const suite = isRecord(item) && isRecord(item.check_suite) ? item.check_suite : null;
        if (!isRecord(item) || typeof item.name !== "string" || !item.name.trim() ||
            typeof item.head_sha !== "string" || !/^[0-9a-f]{40}$/i.test(item.head_sha) ||
            !suite || typeof suite.head_sha !== "string" || !/^[0-9a-f]{40}$/i.test(suite.head_sha) ||
            typeof item.status !== "string" ||
            !(item.conclusion === null || typeof item.conclusion === "string")) {
          throw new GitHubClientError("GitHub returned an incomplete check-run record.");
        }
        checkRuns.push({
          name: item.name,
          headSha: item.head_sha.toLowerCase(),
          checkSuiteHeadSha: suite.head_sha.toLowerCase(),
          status: item.status,
          conclusion: item.conclusion,
        });
      }
      if (checkRuns.length >= total) break;
      if (payload.check_runs.length < 100) {
        throw new GitHubClientError("GitHub check-run pagination ended before its total count.");
      }
    }
    if (expectedTotal === null || checkRuns.length !== expectedTotal) {
      throw new GitHubClientError("GitHub check-run pagination exceeded the verification page limit.");
    }

    const statuses: GitHubCommitStatus[] = [];
    for (let page = 1; page <= 100; page += 1) {
      const payload = await this.request<unknown>(
        "GET",
        `repos/${owner}/${repo}/commits/${sha}/statuses?per_page=100&page=${page}`,
        undefined,
        signal,
      );
      if (!Array.isArray(payload) || payload.length > 100) {
        throw new GitHubClientError("GitHub returned an incomplete commit-status page.");
      }
      for (const item of payload) {
        if (!isRecord(item) || typeof item.context !== "string" || !item.context.trim() ||
            typeof item.sha !== "string" || !/^[0-9a-f]{40}$/i.test(item.sha) ||
            typeof item.state !== "string") {
          throw new GitHubClientError("GitHub returned an incomplete commit-status record.");
        }
        statuses.push({ context: item.context, sha: item.sha.toLowerCase(), state: item.state });
      }
      if (payload.length < 100) {
        return { repository: repository.fullName, sha: sha.toLowerCase(), checkRuns, statuses };
      }
    }
    throw new GitHubClientError("GitHub commit-status pagination exceeded the verification page limit.");
  }

  async createPullRequest(options: {
    readonly owner: string;
    readonly repo: string;
    readonly title: string;
    readonly body: string;
    readonly head: string;
    readonly base: string;
  }): Promise<GitHubPullRequestCreation> {
    if (options.head === options.base || options.head === "main" || options.head === "master") {
      throw new GitHubClientError("Refusing to open a pull request from the default branch.");
    }
    const existing = await this.findOpenPullRequest(options.owner, options.repo, options.head);
    if (existing) {
      return { pullRequest: existing, created: false };
    }
    const payload = await this.request<{
      number: number;
      state: string;
      merged_at: string | null;
      html_url: string;
      head: { ref: string; sha: string };
      base: { ref: string };
    }>("POST", `repos/${options.owner}/${options.repo}/pulls`, {
      title: options.title,
      body: options.body,
      head: options.head,
      base: options.base,
    });
    if (
      !Number.isSafeInteger(payload.number) ||
      payload.number <= 0 ||
      payload.state !== "open" ||
      typeof payload.html_url !== "string" ||
      !payload.html_url.trim() ||
      typeof payload.head?.ref !== "string" ||
      !payload.head.ref.trim() ||
      typeof payload.head?.sha !== "string" ||
      !/^[0-9a-f]{40}$/i.test(payload.head.sha) ||
      typeof payload.base?.ref !== "string" ||
      !payload.base.ref.trim()
    ) {
      throw new GitHubClientError("GitHub returned an incomplete pull-request creation response.");
    }
    if (payload.merged_at !== null) {
      throw new GitHubClientError("GitHub reported a merged pull request. Redline never merges.");
    }
    return {
      pullRequest: {
        number: payload.number,
        state: payload.state,
        merged: false,
        htmlUrl: payload.html_url,
        headRef: payload.head.ref,
        headSha: payload.head.sha.toLowerCase(),
        baseRef: payload.base.ref,
      },
      created: true,
    };
  }

  async closePullRequest(owner: string, repo: string, number: number): Promise<void> {
    if (!Number.isSafeInteger(number) || number <= 0) {
      throw new GitHubClientError("Refusing to close a pull request with an invalid number.");
    }
    const payload = await this.request<unknown>(
      "PATCH",
      `repos/${owner}/${repo}/pulls/${number}`,
      { state: "closed" },
    );
    if (
      !isRecord(payload) ||
      payload.number !== number ||
      payload.state !== "closed" ||
      payload.merged_at !== null
    ) {
      throw new GitHubClientError(`GitHub did not verify that pull request #${number} was closed.`);
    }
  }

  private async request<T>(method: string, path: string, body?: Record<string, string>, signal?: AbortSignal): Promise<T> {
    assertNotMergeRequest(method, path);
    if (this.#token || this.#fetcher) {
      const response = await (this.#fetcher ?? fetch)(`https://api.github.com/${path.replace(/^\//, "")}`, {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${this.#token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(signal ? { signal } : {}),
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (!response.ok) {
        throw new GitHubClientError(`GitHub request failed with HTTP ${response.status} for ${path}`);
      }
      return (await response.json()) as T;
    }

    const args = ["api", "--method", method, path];
    if (body) {
      for (const [key, value] of Object.entries(body)) {
        args.push("-f", `${key}=${value}`);
      }
    }
    const result = await runCommand("gh", args, { timeoutMs: 30_000, env: githubCliEnvironment() });
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`;
      throw new GitHubClientError(redactSecrets(`GitHub CLI request failed for ${path}: ${detail}`));
    }
    try {
      return JSON.parse(result.stdout) as T;
    } catch {
      throw new GitHubClientError("GitHub CLI returned invalid JSON.");
    }
  }
}
