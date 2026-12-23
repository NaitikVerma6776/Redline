# REDLINE

**A checkpointed workflow prototype for safer, reviewable software maintenance.**

REDLINE explores how a maintenance agent can discover eligible SonarQube Cloud issues, coordinate analysis and validation, isolate proposed changes, and prepare them for human review. Its design emphasizes bounded execution, explicit checkpoints, local visibility, and fail-closed security decisions.

> **Prototype status:** REDLINE is not currently an autonomous repair service. The synthetic demonstrations exercise orchestration and recovery; they do not repair a production repository. Tirion's tool transcript and broker receipts are not independently authenticated, so the unconditional trusted-provenance guard rejects production repair and proposal execution. No live pull request has been verified.

## Contents

- [What REDLINE does](#what-redline-does)
- [Capabilities and verification status](#capabilities-and-verification-status)
- [Architecture](#architecture)
- [Workflow](#workflow)
- [Security model](#security-model)
- [Requirements and installation](#requirements-and-installation)
- [Configuration](#configuration)
- [Run the demonstrations](#run-the-demonstrations)
- [CLI commands](#cli-commands)
- [Testing](#testing)
- [Six-hour unattended run](#six-hour-unattended-run)
- [Repository layout](#repository-layout)
- [Contributing](#contributing)
- [License and acknowledgements](#license-and-acknowledgements)

## What REDLINE does

Maintenance work often starts with a noisy issue list and crosses several trust boundaries: issue discovery, code analysis, file changes, tests, quality gates, and publication. REDLINE is a prototype for coordinating those steps as a persistent workflow rather than treating a model response as a completed repair.

The project aims to:

- Filter and normalize SonarQube Cloud issue records.
- Orchestrate bounded work with Omega, persistent state, and recovery checkpoints.
- Run Tirion in an isolated worktree with a dedicated MCP file broker.
- Validate candidate changes with repository tests and exact-commit checks.
- Prepare an unmerged GitHub pull request only after required validation succeeds.
- Show workflow, validation, and recovery state in a loopback-only dashboard.

The project does not claim that these goals are all currently proven end to end. The status table below distinguishes implementation from runtime evidence.

## Capabilities and verification status

| Capability | Status |
| --- | --- |
| Omega workflow orchestration, state, retry, and checkpoint/recovery logic | Implemented; synthetic smoke and crash-recovery paths exist |
| SonarQube Cloud issue parsing and pagination | Implemented; genuine issue records were previously inspected read-only; no current analysis or quality gate for this submission is claimed |
| Tirion runner and dedicated MCP broker | Implemented in source; broker receipts are diagnostic, and real broker-only runtime enforcement is not established |
| Trusted tool provenance | **Fail-closed**; untrusted Tirion evidence cannot authorize a repair or proposal |
| Repair validation | Test and worktree validation paths are implemented; a genuine production repair has not completed |
| GitHub required-check validation | Implemented with exact-commit checks and mocked tests; live GitHub check validation is unverified |
| Branch push and pull-request creation | Implemented behind validation and provenance gates; live PR creation is unverified and currently blocked by provenance |
| Automatic merge | Not implemented; REDLINE does not merge pull requests |
| Dashboard | Implemented as a local, read-only monitor; `?demo=1` shows explicitly simulated in-memory data |
| Six-hour unattended run | Historical orchestration/recovery polling evidence is included; it completed no repairs and created no PRs |
| Offline test suite | Tests are present. The most recent publication verification was interrupted by resource exhaustion and did not produce a complete summary |

## Architecture

```mermaid
flowchart TD
  CLI[REDLINE CLI] --> Omega[Omega workflow orchestration]
  Omega --> State[Persistent state and checkpoints]
  Omega --> Sonar[SonarQube Cloud adapter]
  Sonar --> Issues[Normalized issue records]
  Issues --> Fix[Repair coordinator]
  Fix --> Worktree[Isolated worktree and fingerprint checks]
  Fix --> Tirion[Tirion runner]
  Tirion --> MCP[Nightshift MCP broker]
  MCP --> Worktree
  Worktree --> Tests[Repository test execution]
  Tests --> Checks[GitHub exact-commit checks]
  Checks --> Gate[SonarQube Cloud quality gate]
  Gate --> PR[Unmerged pull-request preparation]
  Fix -. fail-closed provenance guard .-> Block[Repair/proposal authorization blocked]
  State --> Recovery[Checkpoint recovery]
  State --> Dashboard[Loopback read-only dashboard]
```

### Main components

- **Omega** coordinates workflow stages, retries, persistent state, and recovery.
- **SonarQube Cloud adapter** authenticates, retrieves project issue pages, normalizes issue fields, and reads analysis/quality-gate responses.
- **Tirion integration** starts a coding-agent process with a private prompt file and a launch-scoped MCP configuration.
- **MCP broker** exposes bounded `read_file` and `write_file` operations constrained to the isolated worktree. It applies path/protected-file checks and redacts credential-like content from reads.
- **Validation adapters** execute repository tests, inspect worktree state, check exact commit identities, and read Sonar/GitHub validation results.
- **Recovery and dashboard** persist workflow checkpoints and expose read-only local status.

## Workflow

1. **Discover issues.** The SonarQube Cloud adapter requests project issue pages and normalizes issue key, severity, type, status, component, message, and line.
2. **Orchestrate.** Omega schedules workflow stages and persists progress so interrupted work can be inspected or resumed.
3. **Prepare an isolated attempt.** The repair path creates an owned worktree and records base/worktree identity used by later validation.
4. **Request analysis from Tirion.** The runner supplies a private prompt and an MCP configuration. The broker offers only bounded worktree file reads and writes.
5. **Validate.** The workflow checks resulting changes, runs repository tests, and uses protected-file and fingerprint checks.
6. **Check publication conditions.** The proposal path validates required GitHub checks against the exact intended commit and verifies Sonar analysis/quality-gate identity before PR creation.
7. **Stop at the provenance boundary.** The current host cannot independently authenticate all Tirion tool execution. The unconditional guard rejects the repair/proposal, even when diagnostic broker receipts appear internally consistent.
8. **Monitor and recover.** The local dashboard displays persisted status; recovery logic records completed stages and checkpoint decisions.

The last two validation/publication steps are implemented as guarded paths, not verified as a live production repair or PR.

## Security model

REDLINE uses isolated worktrees, path validation, protected-file checks, bounded output, redaction, atomic state writes, process ownership checks, and fail-closed validation. The dashboard binds to loopback and serves read-only GET routes. Synthetic dashboard data is generated in memory and is labelled as simulated.

The Tirion workspace policy in [`tirion-settings.toml`](tirion-settings.toml) denies native file, search, edit, shell, Git, compiler, network, and other listed routes while allowing the named Nightshift broker MCP route. Unmatched MCP routes ask for approval. Workspace policy changes require interactive Tirion review; a file's presence alone does not establish runtime enforcement.

**Broker receipts are not authenticated provenance.** They are hash-chained diagnostics produced by a same-user child process. They do not prove that Tirion could not use another tool route or that the broker observed every operation. Tirion-reported JSONL is also untrusted. REDLINE therefore keeps `requireTrustedToolProvenance()` fail-closed. Do not remove this guard or use a trust override to make a repair proceed.

Never expose `.env`, local Tirion state, runtime databases, worktrees, transcripts, or raw diagnostic outputs. Redaction is best effort; review any data before sharing. See [`SECURITY.md`](SECURITY.md).

## Requirements and installation

- Node.js **22.18 or later**
- npm
- Git for repository operations and Git-based fixture tests
- Tirion and a locally configured provider only for attempted live repair workflows
- SonarQube Cloud and GitHub credentials only for their live adapters

```powershell
npm ci
npm run typecheck
```

Do not commit a real `.env` file. Keep provider credentials in Tirion's local credential store and service tokens in a protected local environment.

## Configuration

Copy [`.env.example`](.env.example) to a local `.env` only when preparing integrations. The synthetic smoke, crash drill, and dashboard demo do not need credentials.

| Variable | Purpose |
| --- | --- |
| `REDLINE_MODE` | Configuration metadata; setting `mock` does not replace live adapters |
| `GITHUB_TOKEN` / `GH_TOKEN` | GitHub API authentication for configured repository operations |
| `GITHUB_OWNER`, `GITHUB_REPO` | Target GitHub repository |
| `REDLINE_GITHUB_REQUIRED_CHECKS` | Comma-separated exact required check-run names; empty or invalid configuration fails closed |
| `SONAR_TOKEN` / `SONARQUBE_TOKEN` | SonarQube Cloud authentication |
| `SONAR_HOST_URL`, `SONAR_PROJECT_KEY`, `SONAR_ORGANIZATION` | SonarQube Cloud endpoint and project identity |
| `TIRION_PATH` | Optional Tirion executable path |
| `TIRION_BUILD_PROVIDER`, `TIRION_BUILD_MODEL` | Tirion provider/model selection; provider credentials remain in Tirion's credential store |
| `OMEGA_STORE_KEY` | Key for encrypted local Omega state; retain it to recover that state |
| `NIGHTWATCH_POLL_INTERVAL_MS`, `NIGHTWATCH_MAX_ISSUES`, `NIGHTWATCH_MAX_CORRECTION_ATTEMPTS` | Workflow polling and issue/attempt limits |
| `REDLINE_MAX_RUNTIME_MS`, `REDLINE_RETRY_ATTEMPTS`, `REDLINE_STALL_MS` | Runtime, retry, and stalled-stage limits |
| `REDLINE_DASHBOARD_PORT`, `REDLINE_DASHBOARD_REFRESH_MS` | Local dashboard port and refresh interval |

The sample Sonar project key still names the previously configured Nightshift Sonar project. A GitHub repository rename does not imply that the Sonar project key changed; verify project identity before live use. The sample check name must also be confirmed against actual GitHub check runs before relying on it.

## Run the demonstrations

### Synthetic smoke workflow

```powershell
npm run smoke
```

Runs a short local Omega workflow with an echo model. It demonstrates orchestration and state handling, not Sonar issue discovery or code repair.

### Crash-recovery demonstration

```powershell
npm run drill:crash
```

Uses a disposable child workflow to demonstrate interruption, checkpoint visibility, and recovery. It does not demonstrate production repair. Windows process/job restrictions can prevent the child process from starting; inspect the reported diagnostic if this command fails.

### Dashboard

```powershell
$env:REDLINE_DASHBOARD_PORT = "4174"
npm run dashboard
```

Open [http://127.0.0.1:4174/?demo=1](http://127.0.0.1:4174/?demo=1) for a clearly labelled **DEMO / SIMULATED DATA** workflow. The sample issue, repair attempt, validation, and recovery are synthetic; the demo does not write production runtime state, edit a repository, or create a PR.

Open [http://127.0.0.1:4174/](http://127.0.0.1:4174/) for normal mode. Normal mode reads persisted dashboard data and does not substitute synthetic data when no run is available. Stop the server with Ctrl+C.

## CLI commands

| Command | Purpose |
| --- | --- |
| `npm run redline -- --help` | Start the REDLINE CLI |
| `npm run scan` | Query the configured issue source |
| `npm run fix` | Start the guarded repair workflow |
| `npm run propose` | Start guarded validation/proposal handling |
| `npm run shift` | Run the persistent unattended workflow |
| `npm run recover` | Inspect/resume eligible interrupted workflow state |
| `npm run dashboard` | Start the local read-only dashboard |
| `npm run smoke` | Run the synthetic workflow demonstration |
| `npm run drill:crash` | Run the crash/recovery demonstration |

Commands that use configured live services can contact those services or invoke Tirion. The production repair and proposal paths currently fail closed at the provenance guard. Do not treat these commands as a live repair demo.

## Testing

```powershell
npm run typecheck
npm run test:offline
npm run smoke
npm run drill:crash
```

`test:offline` skips tests named with the `live ` prefix. Most service integration tests use fixtures or mocked APIs; a passing offline suite would not prove live GitHub checks, a current Sonar quality gate, broker-only Tirion enforcement, or successful production repair.

**Publication verification note:** In the latest check, typecheck passed with a bounded Node heap. The npm smoke wrapper failed to spawn `tsx` in this Windows execution environment, while direct smoke entry-point execution succeeded. The crash drill failed before reporting a Windows job process ID. The offline suite began but was interrupted after system memory exhaustion and has no complete test summary. These results are not represented as a passing full suite.

## Six-hour unattended run

The included [six-hour run record](evidence/omega-six-hour-run.jsonl) documents the 2026-12-22 19:48:17 UTC to 2026-12-23 01:49:04 UTC unattended orchestration/recovery window, with a six-hour configured maximum and 15-minute poll interval. Its 25 recovery decisions were all `skip_completed`. **It produced no repairs and no pull requests.** This is evidence of orchestration/recovery polling only, not six hours of autonomous coding.

## Repository layout

| Path | Contents |
| --- | --- |
| `src/adapters/` | SonarQube Cloud, GitHub, Git, process, test, and Omega adapters |
| `src/fix/` | Guarded repair flow, Tirion runner, MCP broker, and evidence checks |
| `src/propose/` | Required exact-commit check and guarded proposal flow |
| `src/scan/` | Issue parsing, normalization, and scanning |
| `src/workflow/` | Persistent orchestration, issue state, locks, and recovery |
| `src/dashboard/`, `dashboard/` | Loopback HTTP server, snapshot loading, and browser UI |
| `src/smoke/` | Synthetic smoke, probe, and crash-recovery demonstrations |
| `tests/` | Offline and mocked security, adapter, workflow, and proposal tests |
| `.github/workflows/` | SonarQube Cloud analysis workflow for configured branches |
| `evidence/` | The explicitly selected six-hour orchestration/recovery record |
| `SECURITY.md` | Security and private runtime-data handling guidance |

## Contributing

Contributions should preserve fail-closed security behavior and clearly distinguish fixture evidence from live integration results. Before opening a contribution:

1. Install the locked dependencies with `npm ci`.
2. Run typecheck and relevant offline tests.
3. Describe tests as mocked, synthetic, or live, as applicable.
4. Do not include credentials, local runtime state, raw transcripts, or private evidence.
5. Never claim successful repair/provenance or a live PR without independently reviewable evidence.

## License and acknowledgements

See [`LICENSE`](LICENSE) for the project license. REDLINE was developed for the WeMakeDevs Night Shift hackathon and builds on Omega workflow orchestration, Tirion, SonarQube Cloud, and GitHub APIs.
