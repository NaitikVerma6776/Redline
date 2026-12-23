import assert from "node:assert/strict";
import { test } from "node:test";
import {
  GitHubClient,
  type GitHubCommitCheckSnapshot,
} from "../src/adapters/github.js";
import { gateAllowsProposal } from "../src/adapters/sonar.js";
import {
  evaluateCommitChecks,
  parseRequiredCheckNames,
  waitForSuccessfulCommitChecks,
} from "../src/propose/commit-checks.js";
import { isProposalPullRequest, verifyLatestAnalysis } from "../src/propose/engine.js";
import type { GitHubPullRequest } from "../src/adapters/github.js";

const repository = "fixture-owner/fixture-repo";
const sha = "a".repeat(40);
const otherSha = "b".repeat(40);
const requiredChecks = ["fixture workflow"];

function checkSnapshot(overrides: Partial<GitHubCommitCheckSnapshot> = {}): GitHubCommitCheckSnapshot {
  return {
    repository,
    sha,
    checkRuns: [{
      name: "fixture workflow",
      headSha: sha,
      checkSuiteHeadSha: sha,
      status: "completed",
      conclusion: "success",
    }],
    statuses: [],
    ...overrides,
  };
}

function evaluate(snapshot: GitHubCommitCheckSnapshot, required = requiredChecks) {
  return evaluateCommitChecks(snapshot, repository, sha, required);
}

test("commit checks accept only complete success for the exact repository and SHA", () => {
  assert.equal(evaluate(checkSnapshot()), "passed");
  assert.throws(() => evaluate(checkSnapshot({ repository: "other/repo" })), /different repository/);
  assert.throws(() => evaluate(checkSnapshot({ sha: otherSha })), /stale commit/);
  assert.throws(() => evaluate(checkSnapshot({ checkRuns: [] })), /no checks|missing: fixture workflow/);
});

test("commit checks reject stale check-suite identity and failed or cancelled runs", () => {
  assert.throws(() => evaluate(checkSnapshot({
    checkRuns: [{ name: "fixture workflow", headSha: sha, checkSuiteHeadSha: otherSha, status: "completed", conclusion: "success" }],
  })), /mismatched check-run identity/);
  for (const conclusion of ["failure", "cancelled", "timed_out", "action_required", "stale", "skipped"]) {
    assert.throws(() => evaluate(checkSnapshot({
      checkRuns: [{ name: "fixture workflow", headSha: sha, checkSuiteHeadSha: sha, status: "completed", conclusion }],
    })), /did not succeed/);
  }
});

test("pending commit checks are polled within bounded attempts", async () => {
  let reads = 0;
  const result = await waitForSuccessfulCommitChecks({
    repository,
    sha,
    requiredCheckNames: requiredChecks,
    attempts: 3,
    intervalMs: 1,
    timeoutMs: 100,
    sleep: async () => undefined,
    read: async () => {
      reads += 1;
      return reads === 1
        ? checkSnapshot({ checkRuns: [{ name: "fixture workflow", headSha: sha, checkSuiteHeadSha: sha, status: "in_progress", conclusion: null }] })
        : checkSnapshot();
    },
  });
  assert.equal(result.sha, sha);
  assert.equal(reads, 2);
  await assert.rejects(() => waitForSuccessfulCommitChecks({
    repository,
    sha,
    requiredCheckNames: requiredChecks,
    attempts: 2,
    intervalMs: 0,
    timeoutMs: 10,
    sleep: async () => undefined,
    read: async () => checkSnapshot({
      statuses: [{ context: "fixture status", sha, state: "pending" }],
    }),
  }), /remained pending or timed out/);
});

test("stalled GitHub requests are aborted at the overall deadline", async () => {
  let aborted = false;
  await assert.rejects(() => waitForSuccessfulCommitChecks({
    repository,
    sha,
    requiredCheckNames: requiredChecks,
    attempts: 5,
    intervalMs: 1,
    timeoutMs: 20,
    read: (signal) => new Promise<GitHubCommitCheckSnapshot>((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        aborted = true;
        reject(new DOMException("The operation was aborted.", "AbortError"));
      }, { once: true });
    }),
  }), /AbortError|aborted|deadline/);
  assert.equal(aborted, true);
});

test("GitHub adapter forwards deadline aborts to the active fetch request", async () => {
  let requestSignal: AbortSignal | null = null;
  const client = new GitHubClient("", async (_input, init) => new Promise<Response>((_resolve, reject) => {
    requestSignal = init?.signal ?? null;
    requestSignal?.addEventListener("abort", () => {
      reject(new DOMException("The operation was aborted.", "AbortError"));
    }, { once: true });
  }));
  await assert.rejects(() => waitForSuccessfulCommitChecks({
    repository,
    sha,
    requiredCheckNames: requiredChecks,
    timeoutMs: 20,
    read: (signal) => client.getCommitChecks("fixture-owner", "fixture-repo", sha, signal),
  }), /AbortError|aborted|deadline/);
  assert.ok(requestSignal);
  const wasAborted = () => requestSignal?.aborted === true;
  assert.equal(wasAborted(), true);
});

test("abort errors fail closed and repeated pending reads respect the overall timeout", async () => {
  await assert.rejects(() => waitForSuccessfulCommitChecks({
    repository,
    sha,
    requiredCheckNames: requiredChecks,
    timeoutMs: 100,
    read: async () => { throw new DOMException("The operation was aborted.", "AbortError"); },
  }), /AbortError|aborted/);

  let reads = 0;
  await assert.rejects(() => waitForSuccessfulCommitChecks({
    repository,
    sha,
    requiredCheckNames: requiredChecks,
    attempts: 10,
    intervalMs: 2,
    timeoutMs: 35,
    read: async () => {
      reads += 1;
      await new Promise((resolve) => setTimeout(resolve, 12));
      return checkSnapshot({ checkRuns: [{
        name: "fixture workflow", headSha: sha, checkSuiteHeadSha: sha, status: "in_progress", conclusion: null,
      }] });
    },
  }), /remained pending or timed out|deadline/);
  assert.ok(reads >= 1 && reads <= 3);
});

test("commit statuses reject missing, mismatched, pending, and failed records", () => {
  assert.throws(() => evaluate(checkSnapshot({ checkRuns: [], statuses: [] })), /no checks|missing: fixture workflow/);
  assert.throws(() => evaluate(checkSnapshot({
    checkRuns: [], statuses: [{ context: "fixture", sha: otherSha, state: "success" }],
  }), ["fixture"]), /mismatched commit-status identity/);
  assert.equal(evaluate(checkSnapshot({
    checkRuns: [], statuses: [{ context: "fixture workflow", sha, state: "pending" }],
  })), "pending");
  assert.throws(() => evaluate(checkSnapshot({
    checkRuns: [], statuses: [{ context: "fixture", sha, state: "failure" }],
  }), ["fixture"]), /did not succeed/);
});

test("required check names fail closed for empty, invalid, or duplicate configuration", () => {
  assert.throws(() => parseRequiredCheckNames(undefined), /at least one/);
  assert.throws(() => parseRequiredCheckNames(""), /at least one/);
  assert.throws(() => parseRequiredCheckNames("analyze,,build"), /invalid check name/);
  assert.throws(() => parseRequiredCheckNames("analyze, ANALYZE"), /duplicate check names/);
  assert.deepEqual(parseRequiredCheckNames("analyze, unit tests"), ["analyze", "unit tests"]);
  assert.throws(() => evaluate(checkSnapshot(), []), /Invalid or empty/);
});

test("every required check must occur exactly once and succeed", () => {
  const run = (name: string, status = "completed", conclusion: string | null = "success") => ({
    name, headSha: sha, checkSuiteHeadSha: sha, status, conclusion,
  });
  assert.throws(() => evaluate(checkSnapshot(), ["fixture workflow", "missing"]), /missing: missing/);
  assert.throws(() => evaluate(checkSnapshot({ checkRuns: [run("fixture workflow"), run("fixture workflow")] })), /duplicated/);
  assert.throws(() => evaluate(checkSnapshot({ checkRuns: [run("fixture workflow", "completed", "failure")] })), /did not succeed/);
  assert.equal(evaluate(checkSnapshot({ checkRuns: [run("fixture workflow", "in_progress", null)] })), "pending");
  assert.equal(evaluate(checkSnapshot({ checkRuns: [run("fixture workflow"), run("extra successful check")] })), "passed");
});

test("Sonar analysis validation rejects stale IDs and mismatched revisions", async () => {
  const sonar = {
    analyses: async () => [{ key: "analysis-fixture", date: "2026-12-23", revision: sha }],
    qualityGate: async () => ({ status: "OK", conditions: [] }),
    searchScopedOpenIssues: async () => ({ total: 0, issues: [] }),
  };
  await verifyLatestAnalysis(sonar, "fixture-project", "fixture-branch", sha, "analysis-fixture");
  await assert.rejects(() => verifyLatestAnalysis(sonar, "fixture-project", "fixture-branch", sha, "stale-analysis"), /changed or no longer matches/);
  await assert.rejects(() => verifyLatestAnalysis({ ...sonar, analyses: async () => [{ key: "analysis-fixture", date: "2026-12-23", revision: otherSha }] },
    "fixture-project", "fixture-branch", sha, "analysis-fixture"), /changed or no longer matches/);
});

test("PR metadata must match the expected base, head branch, and exact commit", () => {
  const pull: GitHubPullRequest = {
    number: 1,
    state: "open",
    merged: false,
    htmlUrl: "https://example.invalid/fixture/pull/1",
    headRef: "redline/fix-fixture",
    headSha: sha,
    baseRef: "main",
  };
  assert.equal(isProposalPullRequest(pull, "redline/fix-fixture", "main", sha), true);
  assert.equal(isProposalPullRequest({ ...pull, baseRef: "other" }, "redline/fix-fixture", "main", sha), false);
  assert.equal(isProposalPullRequest({ ...pull, headRef: "other" }, "redline/fix-fixture", "main", sha), false);
  assert.equal(isProposalPullRequest({ ...pull, headSha: otherSha }, "redline/fix-fixture", "main", sha), false);
  assert.equal(isProposalPullRequest({ ...pull, merged: true }, "redline/fix-fixture", "main", sha), false);
});

test("failed or unknown Sonar quality gates are not proposal-eligible", () => {
  assert.equal(gateAllowsProposal("OK"), true);
  assert.equal(gateAllowsProposal("ERROR"), false);
  assert.equal(gateAllowsProposal("UNKNOWN"), false);
});

test("GitHub check API pagination is complete and malformed pages fail closed", async () => {
  const seen: string[] = [];
  const allRuns = Array.from({ length: 101 }, (_, index) => ({
    name: `fixture-${index}`,
    head_sha: sha,
    status: "completed",
    conclusion: "success",
    check_suite: { head_sha: sha },
  }));
  const allStatuses = Array.from({ length: 101 }, (_, index) => ({
    context: `fixture-status-${index}`,
    sha,
    state: "success",
  }));
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    seen.push(`${url.pathname}${url.search}`);
    if (url.pathname === "/repos/fixture-owner/fixture-repo") {
      return new Response(JSON.stringify({
        full_name: repository, private: false, default_branch: "main", size: 1, html_url: "https://example.invalid/repo",
      }), { status: 200 });
    }
    if (url.pathname.endsWith("/check-runs")) {
      const page = Number(url.searchParams.get("page"));
      return new Response(JSON.stringify({ total_count: allRuns.length, check_runs: allRuns.slice((page - 1) * 100, page * 100) }), { status: 200 });
    }
    const page = Number(url.searchParams.get("page"));
    return new Response(JSON.stringify(allStatuses.slice((page - 1) * 100, page * 100)), { status: 200 });
  };
  const client = new GitHubClient("", fetcher);
  const snapshot = await client.getCommitChecks("fixture-owner", "fixture-repo", sha);
  assert.equal(snapshot.checkRuns.length, 101);
  assert.equal(snapshot.statuses.length, 101);
  assert.equal(seen.filter((path) => path.includes("/check-runs?")).length, 2);
  assert.equal(seen.some((path) => path.includes("/statuses?")), true);

  const incomplete = new GitHubClient("", async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/repos/fixture-owner/fixture-repo") {
      return new Response(JSON.stringify({
        full_name: repository, private: false, default_branch: "main", size: 1, html_url: "https://example.invalid/repo",
      }), { status: 200 });
    }
    if (url.pathname.endsWith("/check-runs")) {
      return new Response(JSON.stringify({ total_count: 2, check_runs: [] }), { status: 200 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  });
  await assert.rejects(() => incomplete.getCommitChecks("fixture-owner", "fixture-repo", sha), /pagination ended before its total count/);
});

test("GitHub duplicate lookup reuses an existing open fixture PR without POST", async () => {
  const methods: string[] = [];
  const client = new GitHubClient("", async (_input, init) => {
    methods.push(init?.method ?? "GET");
    return new Response(JSON.stringify([{
      number: 9,
      state: "open",
      merged_at: null,
      html_url: "https://example.invalid/fixture/pull/9",
      head: { ref: "redline/fix-fixture", sha },
      base: { ref: "main" },
    }]), { status: 200 });
  });
  const creation = await client.createPullRequest({
    owner: "fixture-owner", repo: "fixture-repo", title: "Fixture", body: "Fixture only",
    head: "redline/fix-fixture", base: "main",
  });
  assert.equal(creation.created, false);
  assert.equal(creation.pullRequest.headSha, sha);
  assert.deepEqual(methods, ["GET"]);
});
