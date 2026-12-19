# Redline

Your autonomous open-source engineering team that works while you sleep.

Redline is being built for the WeMakeDevs Night Shift hackathon. Omega orchestrates the agent crew. Tirion is the coding agent used at runtime to edit code. SonarQube decides whether a change is fit to propose. Cursor was used for planning, Phase 1 verification, and the Phase 2A adapter implementation.

Planning documents are in `planning/`. Implementation is proceeding phase by phase. The intended project repository is `NaitikVerma6776/nightshift`.

## Requirements

- Node.js 22.18 or later
- npm
- Tirion, for development and for the runtime fix step
- A model provider for Omega and Tirion when running outside the keyless probe

## Phase 1 checks

These commands use Omega's keyless `echo` model. They do not call GitHub, Tirion, or SonarQube.

```bash
npm install
npm run smoke
npm run drill:crash
npm run probe:subagent
npm test
```

`npm run drill:crash` starts a child workflow, kills it after discovery has been checkpointed, and resumes at investigation. Discovery is not executed again. Omega records the interrupted investigation as an indeterminate journal entry and refuses to repeat it. NightWatch then inspects that outcome and resumes the same checkpoint under a new journal run id, so only the unfinished step runs again.

## Phase 2A adapters

These commands use the real Omega, SonarQube Cloud, Tirion, and GitHub integrations. They do not fix issues or open pull requests.

```bash
npm run typecheck
npm test
npm run adapters:check
```

`npm run adapters:check` writes redacted evidence to `evidence/phase-2a-adapter-check.json`. The intended SonarQube project is `nightshift`. The disposable Phase 1.5 repository is rejected as the production target.

## Phase 2B scan

```bash
npm run scan
```

`npm run scan` reads open issues and security hotspots from `NaitikVerma6776_nightshift` and writes `evidence/phase-2b-scan-report.json`. An empty issue list is a successful scan.

## Phase 2C fix

```bash
npm run fix
```

`npm run fix` scans the production project and starts an autonomous fix only for an eligible Phase 2B issue. If there is no eligible issue, it reports that no autonomous fix was started and exits successfully. A fix runs in an isolated worktree. The default branch is not modified, and no pull request is opened in this phase. Fixture tests use mocked SonarQube records and temporary repositories. They are not evidence that a production issue was fixed.

## Phase 2D proposal

```bash
npm run propose
```

`npm run propose` scans the production project. If there is no eligible issue, it exits successfully without creating a branch, running a fix, or opening a pull request. After a successful Phase 2C fix, it re-runs tests, commits on the isolated branch, checks GitHub write access, waits for SonarQube analysis of that branch, and opens an unmerged pull request only when the quality gate is `OK`, the original issue is resolved, and no new blocker or critical issue appeared. Redline never merges the pull request.

SonarQube Cloud automatic analysis currently analyses `main` and pull-request branches. It does not analyse a standalone fix branch. Phase 2D therefore refuses to open a pull request unless a real branch analysis result is returned. Fixture tests mock that analysis. A mocked result is not a live SonarQube validation.

## Phase 2E unattended runner

```bash
npm run shift
npm run recover
```

`npm run shift` starts the persistent Omega workflow. It checkpoints after each stage, resumes from the last verified checkpoint, retries transient failures a bounded number of times, and stops on SIGINT or SIGTERM. `npm run recover` continues an interrupted workflow and refuses to guess when the saved state is incomplete. The six-hour procedure is in `planning/phase-2e-six-hour-procedure.md`. A six-hour pass must not be claimed until six real hours of logs exist.

## Phase 2F dashboard

```bash
npm run dashboard
```

`npm run dashboard` starts a read-only local monitor at `http://127.0.0.1:4173`. It reads persisted workflow state, evidence reports, and run logs. Missing data is shown as unavailable, not as zero. The page refreshes on `REDLINE_DASHBOARD_REFRESH_MS`. The dashboard does not start fixes, open pull requests, merge, or bypass quality gates. It does not display credentials or environment variables.

## Configuration

Copy `.env.example` to `.env`. Do not commit tokens. Tirion keeps its model credential in the local Tirion credential store.
