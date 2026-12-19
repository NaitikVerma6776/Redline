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

## Configuration

Copy `.env.example` to `.env`. Do not commit tokens. Tirion keeps its model credential in the local Tirion credential store.
