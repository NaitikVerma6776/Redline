import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig, loadDotEnv, loadWindowsUserSecrets, publicConfig } from "../src/config.js";
import { redactSecrets } from "../src/log.js";
import { assertNotMergeRequest, GitHubClient } from "../src/adapters/github.js";
import {
  assertIsolatedBranch,
  createIsolatedWorktree,
  currentSha,
} from "../src/adapters/git.js";
import { gateAllowsProposal } from "../src/adapters/sonar.js";
import { runAdapterCheck } from "../src/adapters/check.js";
import { redlinePaths } from "../src/paths.js";
import { runCommand } from "../src/adapters/process.js";

test("redaction removes configured secrets and token-shaped values", () => {
  const previous = process.env.SONAR_TOKEN;
  process.env.SONAR_TOKEN = "sonar-secret-value";
  try {
    const redacted = redactSecrets("token=sonar-secret-value gh api ghp_abcdefghijk AIzaSyA-examplekeyvalue123456");
    assert.equal(redacted.includes("sonar-secret-value"), false);
    assert.equal(redacted.includes("ghp_abcdefghijk"), false);
    assert.equal(redacted.includes("AIzaSyA-examplekeyvalue123456"), false);
    assert.match(redacted, /\[redacted\]/);
  } finally {
    if (previous === undefined) {
      delete process.env.SONAR_TOKEN;
    } else {
      process.env.SONAR_TOKEN = previous;
    }
  }
});

test("public config never includes secret values", async () => {
  await loadDotEnv(process.cwd());
  await loadWindowsUserSecrets();
  const config = loadConfig();
  const visible = publicConfig(config);
  const serialized = JSON.stringify(visible);
  if (config.sonarToken) {
    assert.equal(serialized.includes(config.sonarToken), false);
  }
  if (config.githubToken) {
    assert.equal(serialized.includes(config.githubToken), false);
  }
  assert.equal(visible.githubRepo, "nightshift");
  assert.equal("sonarToken" in visible, false);
});

test("disposable Phase 1.5 repository is rejected as the production target", () => {
  const previous = process.env.GITHUB_REPO;
  process.env.GITHUB_REPO = "redline-phase15-sonar";
  assert.throws(() => loadConfig(), /disposable Phase 1 repository/);
  if (previous === undefined) {
    delete process.env.GITHUB_REPO;
  } else {
    process.env.GITHUB_REPO = previous;
  }
});

test("quality gate allows a pull request only when status is OK", () => {
  assert.equal(gateAllowsProposal("OK"), true);
  assert.equal(gateAllowsProposal("ERROR"), false);
  assert.equal(gateAllowsProposal("NONE"), false);
  assert.equal(gateAllowsProposal("WARN"), false);
});

test("GitHub adapter refuses merge requests", () => {
  assert.throws(() => assertNotMergeRequest("PUT", "repos/o/r/pulls/1/merge"), /never merges/);
  assert.throws(() => assertNotMergeRequest("PUT", "/repos/o/r/pulls/1/merge"), /never merges/);
});

test("git adapter creates an isolated worktree and leaves the default branch SHA unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "redline-git-"));
  const repo = join(root, "repo");
  await runCommand("git", ["init", "-b", "main", repo]);
  await runCommand("git", ["-C", repo, "config", "user.name", "Redline Test"]);
  await runCommand("git", ["-C", repo, "config", "user.email", "redline-test@example.com"]);
  await runCommand("git", ["-C", repo, "config", "commit.gpgsign", "false"]);
  await writeFile(join(repo, "README.md"), "phase 2a git fixture\n", "utf8");
  await runCommand("git", ["-C", repo, "add", "README.md"]);
  const commit = await runCommand("git", ["-C", repo, "commit", "-m", "fixture"]);
  assert.equal(commit.exitCode, 0, commit.stderr);
  const mainBefore = await currentSha(repo);

  assert.throws(() => assertIsolatedBranch("main", "main"), /default branch/);

  const worktreePath = join(root, "worktree");
  const created = await createIsolatedWorktree({
    repo,
    worktreePath,
    branch: "redline/phase2a-probe",
    startPoint: "main",
    defaultBranch: "main",
  });
  assert.equal(created.branch, "redline/phase2a-probe");
  const mainAfter = await currentSha(repo);
  assert.equal(mainAfter, mainBefore);
});

test("live adapter check uses real Omega, SonarQube, Tirion, and GitHub", async () => {
  await loadDotEnv(process.cwd());
  await loadWindowsUserSecrets();
  const config = loadConfig();
  const result = await runAdapterCheck(config, redlinePaths(process.cwd()));

  assert.equal(result.target, "NaitikVerma6776/nightshift");
  assert.equal(config.sonarProjectKey, "NaitikVerma6776_nightshift");
  assert.equal(result.sonar.authValid, true);
  assert.equal(result.sonar.intendedProjectPresent, true);
  assert.equal(typeof result.sonar.openIssueTotal, "number");
  assert.equal(typeof result.sonar.gateStatus, "string");
  assert.equal(result.github.fullName, "NaitikVerma6776/nightshift");
  assert.equal(result.tirion.buildProvider, "google");
  assert.equal(result.tirion.buildModel, "gemini-4-hydrogen");
  assert.match(String(result.tirion.version), /0\.5\.0\.983/);
  assert.equal(result.tirion.supervisorStatus, "succeeded");
  assert.equal(result.omega.status, "succeeded");
  assert.equal(result.omega.checkpointPhase, "finished");
  assert.equal(JSON.stringify(result).includes(config.sonarToken), false);
  assert.equal(result.ok, true);
});

test("disposable Phase 1.5 Sonar project is rejected as the production target", () => {
  const previous = process.env.SONAR_PROJECT_KEY;
  process.env.SONAR_PROJECT_KEY = "NaitikVerma6776_redline-phase15-sonar";
  try {
    assert.throws(() => loadConfig(), /disposable Phase 1.5 Sonar project/);
  } finally {
    if (previous === undefined) {
      delete process.env.SONAR_PROJECT_KEY;
    } else {
      process.env.SONAR_PROJECT_KEY = previous;
    }
  }
});
