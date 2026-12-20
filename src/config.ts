import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runCommand, windowsSystemExecutable } from "./adapters/process.js";

export type RedlineMode = "live" | "mock";

export interface RedlineConfig {
  readonly mode: RedlineMode;
  readonly githubOwner: string;
  readonly githubRepo: string;
  readonly sonarHostUrl: string;
  readonly sonarOrganization: string;
  readonly sonarProjectKey: string;
  readonly sonarToken: string;
  readonly githubToken: string;
  readonly tirionPath: string;
  readonly tirionBuildProvider: string;
  readonly tirionBuildModel: string;
  readonly pollIntervalMs: number;
  readonly maxIssues: number;
  readonly maxCorrectionAttempts: number;
  readonly maxRuntimeMs: number;
  readonly retryAttempts: number;
  readonly stallMs: number;
  readonly dashboardPort: number;
  readonly dashboardRefreshMs: number;
}

export interface PublicRedlineConfig {
  readonly mode: RedlineMode;
  readonly githubOwner: string;
  readonly githubRepo: string;
  readonly sonarHostUrl: string;
  readonly sonarOrganization: string;
  readonly sonarProjectKey: string;
  readonly tirionPath: string;
  readonly tirionBuildProvider: string;
  readonly tirionBuildModel: string;
  readonly pollIntervalMs: number;
  readonly maxIssues: number;
  readonly maxCorrectionAttempts: number;
  readonly sonarTokenPresent: boolean;
  readonly githubTokenPresent: boolean;
}

const DISPOSABLE_REPOS = new Set([
  "redline-phase15-sonar",
  "redline-phase1-probe-20261218193744",
]);

const DISPOSABLE_SONAR_PROJECTS = new Set([
  "NaitikVerma6776_redline-phase15-sonar",
]);

export const NIGHTSHIFT_SONAR_PROJECT_KEY = "NaitikVerma6776_nightshift";
export const REDLINE_TIRION_PROVIDER = "anthropic";
export const REDLINE_TIRION_MODEL = "claude-sonnet-5-5";
export const REDLINE_TIRION_BACKUP_PROVIDER = "google";
export const REDLINE_TIRION_BACKUP_MODEL = "gemini-4-hydrogen";

function env(name: string, fallback = ""): string {
  return process.env[name]?.trim() || fallback;
}

function parsePositiveInt(value: string, fallback: number): number {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export async function loadDotEnv(root: string): Promise<void> {
  try {
    const raw = await readFile(join(root, ".env"), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }
      const separator = trimmed.indexOf("=");
      if (separator <= 0) {
        continue;
      }
      const key = trimmed.slice(0, separator).trim();
      const value = trimmed.slice(separator + 1).trim();
      if (process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

function defaultTirionPath(): string {
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    return join(localAppData, "Programs", "tirion", "tirion.exe");
  }
  return "tirion";
}

const WINDOWS_USER_SECRETS = ["SONAR_TOKEN", "SONARQUBE_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"] as const;

export async function loadWindowsUserSecrets(): Promise<void> {
  if (process.platform !== "win32") {
    return;
  }
  for (const name of WINDOWS_USER_SECRETS) {
    if (process.env[name]) {
      continue;
    }
    const result = await runCommand(
      windowsSystemExecutable("powershell.exe"),
      ["-NoProfile", "-Command", `[Environment]::GetEnvironmentVariable('${name}','User')`],
      { timeoutMs: 10_000 },
    );
    const value = result.stdout.trim();
    if (result.exitCode === 0 && value) {
      process.env[name] = value;
    }
  }
}

export function loadConfig(): RedlineConfig {
  const modeValue = env("REDLINE_MODE", env("NIGHTWATCH_MODE", "live"));
  const mode: RedlineMode = modeValue === "mock" ? "mock" : "live";
  const githubRepo = env("GITHUB_REPO", env("REDLINE_GITHUB_REPO", "nightshift"));
  if (DISPOSABLE_REPOS.has(githubRepo)) {
    throw new Error(
      `Refusing disposable Phase 1 repository ${githubRepo} as the Redline production target.`,
    );
  }
  const sonarProjectKey = env("SONAR_PROJECT_KEY", NIGHTSHIFT_SONAR_PROJECT_KEY);
  if (DISPOSABLE_SONAR_PROJECTS.has(sonarProjectKey)) {
    throw new Error(
      `Refusing disposable Phase 1.5 Sonar project ${sonarProjectKey} as the Redline production target.`,
    );
  }

  return {
    mode,
    githubOwner: env("GITHUB_OWNER", env("REDLINE_GITHUB_OWNER", "NaitikVerma6776")),
    githubRepo,
    sonarHostUrl: env("SONAR_HOST_URL", "https://sonarcloud.io").replace(/\/$/, ""),
    sonarOrganization: env("SONAR_ORGANIZATION", "naitikverma6776"),
    sonarProjectKey,
    sonarToken: env("SONAR_TOKEN", env("SONARQUBE_TOKEN")),
    githubToken: env("GITHUB_TOKEN", env("GH_TOKEN")),
    tirionPath: env("TIRION_PATH", defaultTirionPath()),
    tirionBuildProvider: env("TIRION_BUILD_PROVIDER", REDLINE_TIRION_PROVIDER),
    tirionBuildModel: env("TIRION_BUILD_MODEL", REDLINE_TIRION_MODEL),
    pollIntervalMs: parsePositiveInt(env("REDLINE_POLL_INTERVAL_MS", env("NIGHTWATCH_POLL_INTERVAL_MS")), 900_000),
    maxIssues: parsePositiveInt(env("REDLINE_MAX_ISSUES", env("NIGHTWATCH_MAX_ISSUES")), 8),
    maxCorrectionAttempts: parsePositiveInt(
      env("REDLINE_MAX_CORRECTION_ATTEMPTS", env("NIGHTWATCH_MAX_CORRECTION_ATTEMPTS")),
      2,
    ),
    maxRuntimeMs: parsePositiveInt(env("REDLINE_MAX_RUNTIME_MS"), 21_600_000),
    retryAttempts: parsePositiveInt(env("REDLINE_RETRY_ATTEMPTS"), 3),
    stallMs: parsePositiveInt(env("REDLINE_STALL_MS"), 300_000),
    dashboardPort: parsePositiveInt(env("REDLINE_DASHBOARD_PORT"), 4173),
    dashboardRefreshMs: parsePositiveInt(env("REDLINE_DASHBOARD_REFRESH_MS"), 5_000),
  };
}

export function publicConfig(config: RedlineConfig): PublicRedlineConfig {
  return {
    mode: config.mode,
    githubOwner: config.githubOwner,
    githubRepo: config.githubRepo,
    sonarHostUrl: config.sonarHostUrl,
    sonarOrganization: config.sonarOrganization,
    sonarProjectKey: config.sonarProjectKey,
    tirionPath: config.tirionPath,
    tirionBuildProvider: config.tirionBuildProvider,
    tirionBuildModel: config.tirionBuildModel,
    pollIntervalMs: config.pollIntervalMs,
    maxIssues: config.maxIssues,
    maxCorrectionAttempts: config.maxCorrectionAttempts,
    sonarTokenPresent: config.sonarToken.length > 0,
    githubTokenPresent: config.githubToken.length > 0,
  };
}

export function intendedRepository(config: RedlineConfig): string {
  return `${config.githubOwner}/${config.githubRepo}`;
}
