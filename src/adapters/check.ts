import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { intendedRepository, publicConfig, type RedlineConfig } from "../config.js";
import { redactSecrets, serializeRedactedJson } from "../log.js";
import type { RedlinePaths } from "../paths.js";
import { GitHubClient } from "./github.js";
import { runOmegaCheckpointProbe } from "./omega.js";
import { SonarClient } from "./sonar.js";
import { probeTirion, superviseTirionVersion } from "./tirion.js";

export interface AdapterCheckResult {
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly target: string;
  readonly config: ReturnType<typeof publicConfig>;
  readonly sonar: Record<string, unknown>;
  readonly github: Record<string, unknown>;
  readonly tirion: Record<string, unknown>;
  readonly omega: Record<string, unknown>;
  readonly blockers: readonly string[];
  readonly ok: boolean;
}

export async function runAdapterCheck(
  config: RedlineConfig,
  paths: RedlinePaths,
): Promise<AdapterCheckResult> {
  const startedAt = new Date().toISOString();
  const blockers: string[] = [];
  const sonar: Record<string, unknown> = {};
  const github: Record<string, unknown> = {};
  const tirion: Record<string, unknown> = {};
  const omega: Record<string, unknown> = {};

  try {
    const client = new SonarClient(config.sonarHostUrl, config.sonarToken);
    const auth = await client.validate();
    const projects = await client.searchProjects(config.sonarOrganization);
    sonar.authValid = auth.valid;
    sonar.projectCount = projects.paging.total;
    sonar.projectKeys = projects.components.map((project) => project.key);
    const intendedKey = `${config.githubOwner}_${config.githubRepo}`;
    sonar.intendedProjectKey = config.sonarProjectKey || intendedKey;
    sonar.intendedProjectPresent = projects.components.some(
      (project) => project.key === (config.sonarProjectKey || intendedKey),
    );
    if (!auth.valid) {
      blockers.push("SonarQube authentication is not valid.");
    }
    if (!sonar.intendedProjectPresent) {
      blockers.push(
        `SonarQube project ${String(sonar.intendedProjectKey)} is not imported. The disposable Phase 1.5 project is not the production target.`,
      );
    } else {
      const projectKey = config.sonarProjectKey || intendedKey;
      const issues = await client.searchOpenIssues(projectKey);
      const analyses = await client.analyses(projectKey);
      const gate = await client.qualityGate(projectKey, { branch: "main" });
      sonar.openIssueTotal = issues.total;
      sonar.latestAnalysisKey = analyses[0]?.key ?? null;
      sonar.latestAnalysisRevision = analyses[0]?.revision ?? null;
      sonar.gateStatus = gate.status;
    }
  } catch (error) {
    sonar.error = redactSecrets(error instanceof Error ? error.message : String(error));
    blockers.push("SonarQube adapter check failed.");
  }

  try {
    const client = new GitHubClient(config.githubToken);
    const repository = await client.getRepository(config.githubOwner, config.githubRepo);
    const pulls = await client.listOpenPullRequests(config.githubOwner, config.githubRepo);
    github.fullName = repository.fullName;
    github.defaultBranch = repository.defaultBranch;
    github.empty = repository.empty;
    github.private = repository.private;
    github.openPullRequests = pulls.length;
    github.htmlUrl = repository.htmlUrl;
    if (repository.fullName !== intendedRepository(config)) {
      blockers.push("GitHub adapter returned a repository other than the intended nightshift target.");
    }
  } catch (error) {
    github.error = redactSecrets(error instanceof Error ? error.message : String(error));
    blockers.push("GitHub adapter check failed.");
  }

  try {
    const probe = await probeTirion(config.tirionPath);
    const supervised = await superviseTirionVersion(probe.executable);
    tirion.executable = probe.executable;
    tirion.version = probe.version;
    tirion.buildProvider = probe.build.provider;
    tirion.buildModel = probe.build.model;
    tirion.supervisorStatus = supervised.status;
    tirion.supervisorStdout = supervised.stdout.trim();
    tirion.supervisorExitCode = supervised.exitCode;
    if (probe.build.provider !== config.tirionBuildProvider || probe.build.model !== config.tirionBuildModel) {
      blockers.push(
        `Tirion Build is ${probe.build.provider}/${probe.build.model}, expected ${config.tirionBuildProvider}/${config.tirionBuildModel}.`,
      );
    }
    if (supervised.status !== "succeeded" || !supervised.stdout.includes("0.5.0.983")) {
      blockers.push("Omega SubagentSupervisor did not launch Tirion successfully.");
    }
  } catch (error) {
    tirion.error = redactSecrets(error instanceof Error ? error.message : String(error));
    blockers.push("Tirion adapter check failed.");
  }

  try {
    const probe = await runOmegaCheckpointProbe(paths, `phase2a-${Date.now()}`);
    omega.status = probe.status;
    omega.checkpointPhase = probe.checkpointPhase;
    omega.completed = probe.completed;
    omega.checkpointPath = probe.checkpointPath;
    if (probe.status !== "succeeded" || probe.checkpointPhase !== "finished") {
      blockers.push("Omega checkpoint probe did not finish.");
    }
  } catch (error) {
    omega.error = redactSecrets(error instanceof Error ? error.message : String(error));
    blockers.push("Omega adapter check failed.");
  }

  const result: AdapterCheckResult = {
    startedAt,
    finishedAt: new Date().toISOString(),
    target: intendedRepository(config),
    config: publicConfig(config),
    sonar,
    github,
    tirion,
    omega,
    blockers,
    ok: blockers.length === 0,
  };

  await mkdir(paths.evidence, { recursive: true });
  await writeFile(
    join(paths.evidence, "phase-2a-adapter-check.json"),
    `${serializeRedactedJson(result)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  return result;
}
