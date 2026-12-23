import type { GitHubCommitCheckSnapshot } from "../adapters/github.js";

export type CommitCheckEvaluation = "pending" | "passed";

const MAX_REQUIRED_CHECKS = 100;
const MAX_REQUIRED_CHECK_NAME_LENGTH = 200;

export function parseRequiredCheckNames(raw: string | undefined): readonly string[] {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("REDLINE_GITHUB_REQUIRED_CHECKS must name at least one required GitHub check.");
  }
  const names = raw.split(",").map((name) => name.trim());
  if (names.length > MAX_REQUIRED_CHECKS || names.some((name) =>
    !name || name.length > MAX_REQUIRED_CHECK_NAME_LENGTH || /[\r\n\0]/.test(name))) {
    throw new Error("REDLINE_GITHUB_REQUIRED_CHECKS contains an invalid check name.");
  }
  const unique = new Set(names.map((name) => name.toLowerCase()));
  if (unique.size !== names.length) {
    throw new Error("REDLINE_GITHUB_REQUIRED_CHECKS contains duplicate check names.");
  }
  return names;
}

export function evaluateCommitChecks(
  snapshot: GitHubCommitCheckSnapshot,
  expectedRepository: string,
  expectedSha: string,
  requiredCheckNames: readonly string[],
): CommitCheckEvaluation {
  const wantedRepository = expectedRepository.trim().toLowerCase();
  const wantedSha = expectedSha.trim().toLowerCase();
  if (!/^[^/\s]+\/[^/\s]+$/.test(wantedRepository) || !/^[0-9a-f]{40}$/.test(wantedSha)) {
    throw new Error("Invalid repository or commit identity for GitHub checks.");
  }
  if (!Array.isArray(requiredCheckNames) || requiredCheckNames.length < 1 ||
      requiredCheckNames.length > MAX_REQUIRED_CHECKS ||
      requiredCheckNames.some((name) => typeof name !== "string" || !name.trim() ||
        name.length > MAX_REQUIRED_CHECK_NAME_LENGTH || /[\r\n\0]/.test(name)) ||
      new Set(requiredCheckNames.map((name) => name.toLowerCase())).size !== requiredCheckNames.length) {
    throw new Error("Invalid or empty required GitHub check-name configuration.");
  }
  if (snapshot.repository.trim().toLowerCase() !== wantedRepository) {
    throw new Error("GitHub checks belong to a different repository.");
  }
  if (snapshot.sha.toLowerCase() !== wantedSha) {
    throw new Error("GitHub checks belong to a different or stale commit.");
  }
  if (snapshot.checkRuns.length === 0 && snapshot.statuses.length === 0) {
    throw new Error("GitHub returned no checks or commit statuses for the commit.");
  }

  let pending = false;
  const occurrences = new Map<string, number>();
  const observe = (name: string, state: "pending" | "success" | "failure") => {
    occurrences.set(name, (occurrences.get(name) ?? 0) + 1);
    if (state === "pending") pending = true;
    if (state === "failure") throw new Error(`GitHub required check ${name} did not succeed.`);
  };
  for (const run of snapshot.checkRuns) {
    if (!run.name.trim() || run.headSha.toLowerCase() !== wantedSha || run.checkSuiteHeadSha.toLowerCase() !== wantedSha) {
      throw new Error("GitHub returned a missing or mismatched check-run identity.");
    }
    const required = requiredCheckNames.some((name) => name === run.name);
    if (run.status === "queued" || run.status === "in_progress" || run.status === "requested" || run.status === "waiting") {
      pending = true;
      if (required) observe(run.name, "pending");
      continue;
    }
    if (run.status !== "completed" || run.conclusion !== "success") {
      if (required) observe(run.name, "failure");
      throw new Error(`GitHub check ${run.name} did not succeed (${run.conclusion ?? run.status}).`);
    }
    if (required) observe(run.name, "success");
  }

  for (const status of snapshot.statuses) {
    if (!status.context.trim() || status.sha.toLowerCase() !== wantedSha) {
      throw new Error("GitHub returned a missing or mismatched commit-status identity.");
    }
    const required = requiredCheckNames.some((name) => name === status.context);
    if (status.state === "pending" || status.state === "expected") {
      pending = true;
      if (required) observe(status.context, "pending");
      continue;
    }
    if (status.state !== "success") {
      if (required) observe(status.context, "failure");
      throw new Error(`GitHub commit status ${status.context} did not succeed (${status.state}).`);
    }
    if (required) observe(status.context, "success");
  }
  for (const name of requiredCheckNames) {
    const count = occurrences.get(name) ?? 0;
    if (count === 0) throw new Error(`Required GitHub check is missing: ${name}.`);
    if (count > 1) throw new Error(`Required GitHub check is duplicated: ${name}.`);
  }
  return pending ? "pending" : "passed";
}

export async function waitForSuccessfulCommitChecks(options: {
  readonly repository: string;
  readonly sha: string;
  readonly requiredCheckNames: readonly string[];
  readonly read: (signal: AbortSignal) => Promise<GitHubCommitCheckSnapshot>;
  readonly attempts?: number;
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}): Promise<GitHubCommitCheckSnapshot> {
  const attempts = options.attempts ?? 60;
  const intervalMs = options.intervalMs ?? 5_000;
  const timeoutMs = options.timeoutMs ?? 300_000;
  if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 180 ||
      !Number.isSafeInteger(intervalMs) || intervalMs < 0 || intervalMs > 30_000 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 900_000) {
    throw new Error("Invalid GitHub check polling limits.");
  }
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const readTimeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("GitHub commit-check request exceeded the overall polling deadline."));
      }, remaining);
    });
    let snapshot: GitHubCommitCheckSnapshot;
    try {
      snapshot = await Promise.race([options.read(controller.signal), readTimeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (evaluateCommitChecks(snapshot, options.repository, options.sha, options.requiredCheckNames) === "passed") return snapshot;
    if (attempt + 1 < attempts) {
      const remainingAfterRead = deadline - Date.now();
      if (remainingAfterRead <= 0) break;
      await sleep(Math.min(intervalMs, remainingAfterRead));
    }
  }
  throw new Error("GitHub commit checks remained pending or timed out before all checks succeeded.");
}
