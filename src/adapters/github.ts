import { runCommand } from "./process.js";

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
  readonly baseRef: string;
}

export interface GitHubWriteAccess {
  readonly writable: boolean;
  readonly permission: string;
}

export class GitHubClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubClientError";
  }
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

  constructor(token = "") {
    this.#token = token;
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
    try {
      const payload = await this.request<
        Array<{
          number: number;
          state: string;
          merged_at: string | null;
          html_url: string;
          head: { ref: string };
          base: { ref: string };
        }>
      >("GET", `repos/${owner}/${repo}/pulls?state=open&per_page=50`);
      return payload.map((pull) => ({
        number: pull.number,
        state: pull.state,
        merged: pull.merged_at !== null,
        htmlUrl: pull.html_url,
        headRef: pull.head.ref,
        baseRef: pull.base.ref,
      }));
    } catch (error) {
      if (error instanceof GitHubClientError && error.message.includes("HTTP 409")) {
        return [];
      }
      throw error;
    }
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

  async createPullRequest(options: {
    readonly owner: string;
    readonly repo: string;
    readonly title: string;
    readonly body: string;
    readonly head: string;
    readonly base: string;
  }): Promise<GitHubPullRequest> {
    if (options.head === options.base || options.head === "main" || options.head === "master") {
      throw new GitHubClientError("Refusing to open a pull request from the default branch.");
    }
    const existing = await this.findOpenPullRequest(options.owner, options.repo, options.head);
    if (existing) {
      return existing;
    }
    const payload = await this.request<{
      number: number;
      state: string;
      merged_at: string | null;
      html_url: string;
      head: { ref: string };
      base: { ref: string };
    }>("POST", `repos/${options.owner}/${options.repo}/pulls`, {
      title: options.title,
      body: options.body,
      head: options.head,
      base: options.base,
    });
    if (payload.merged_at) {
      throw new GitHubClientError("GitHub reported a merged pull request. Redline never merges.");
    }
    return {
      number: payload.number,
      state: payload.state,
      merged: false,
      htmlUrl: payload.html_url,
      headRef: payload.head.ref,
      baseRef: payload.base.ref,
    };
  }

  private async request<T>(method: string, path: string, body?: Record<string, string>): Promise<T> {
    assertNotMergeRequest(method, path);
    if (this.#token) {
      const response = await fetch(`https://api.github.com/${path.replace(/^\//, "")}`, {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${this.#token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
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
    const result = await runCommand("gh", args, { timeoutMs: 30_000 });
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`;
      throw new GitHubClientError(`GitHub CLI request failed for ${path}: ${detail}`);
    }
    return JSON.parse(result.stdout) as T;
  }
}
