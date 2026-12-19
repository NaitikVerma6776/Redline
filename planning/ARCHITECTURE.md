# Architecture

## Decision

NightWatch is one Node.js process, plus a React dashboard that reads the same durable files.

Omega’s agent runtime, workflows, checkpoints, journals, schedules, and subagent supervisor are TypeScript packages. The Python package `omega-client` calls a running Omega server. It is not the orchestration SDK. The official hackathon starter is a Node.js project using `@future-agi/omega-core`, `@future-agi/omega-sdk`, and `@future-agi/omega-memory`.

The preferred Python backend is therefore incompatible with “Omega must be the actual orchestration framework.” The runtime is TypeScript on Node.js 22.18 or later. This machine has Node v24.19.0 and `node:sqlite`.

Published npm versions checked on 18 December 2026:

- `@future-agi/omega-core` 1.5.0
- `@future-agi/omega-sdk` 1.5.0
- `@future-agi/omega-memory` 1.5.0
- `@future-agi/omega` CLI 1.5.0

Some Omega docs pages still say GA 1.0.1. Implementation will pin the installed version and verify each API against that package’s types and the current docs before use.

## System diagram

```mermaid
flowchart TB
  subgraph operator [Operator]
    UI[React dashboard]
    CLI[nightwatch CLI]
  end

  subgraph process [NightWatch process]
    API[Local HTTP API]
    NM[Night Manager workflow]
    SCH[Omega interval schedule]
    LOG[Timestamped run log]
  end

  subgraph omega [Omega core]
    WF[AgentWorkflowRunner]
    CP[Checkpoint saver]
    JRN[Durable task journal]
    SUB[SubagentSupervisor]
    MEM[Sqlite memory store]
    RUNS[Sqlite workflow run store]
  end

  subgraph agents [Specialist agents]
    DET[Issue Detective]
    INV[Bug Investigator]
    FIX[Fix Engineer]
    QG[Quality Guardian]
  end

  subgraph outside [External systems]
    GH[GitHub API]
    TIR[Tirion CLI]
    SQ[SonarQube Cloud]
    REPO[Isolated git worktree]
  end

  UI --> API
  CLI --> NM
  API --> RUNS
  SCH --> NM
  NM --> WF
  WF --> CP
  WF --> DET
  WF --> INV
  WF --> FIX
  WF --> QG
  DET --> GH
  INV --> REPO
  FIX --> SUB
  SUB --> TIR
  TIR --> REPO
  QG --> REPO
  QG --> SQ
  NM --> GH
  WF --> JRN
  NM --> LOG
  DET --> MEM
```

## Runtime shape

One repository, three packages in a simple npm workspace if the dashboard needs its own build, otherwise one app:

```
nightwatch/
  src/                 TypeScript runtime
  dashboard/           React + TypeScript
  fixtures/sample-lib/ Deterministic target repository used in tests
  planning/
  runs/                Timestamped execution logs
  evidence/            SonarQube and Tirion evidence captured during the hackathon
  .omega/              Omega stores, checkpoints, journals. Gitignored except documented samples.
```

There is no message broker, no Kubernetes, and no separate worker fleet. A single machine is enough for a night shift. Omega’s file and SQLite stores are built for one host.

## Components

### NightWatch CLI

Commands:

- `nightwatch shift start` starts or resumes the current shift.
- `nightwatch shift status` prints shift state from the run store.
- `nightwatch recover` resumes an interrupted workflow from the last saved checkpoint.
- `nightwatch report` writes the morning report from stored task records.
- `nightwatch drill crash` is a test helper that pauses at a named checkpoint so a pull-the-plug demo can kill the process.

The CLI is the unattended entry point. The dashboard is a view and a control surface. Closing the browser does not stop the shift.

### Local API

A small HTTP server bound to localhost. It reads workflow run records, task history, agent status, and logs. It never receives the GitHub token or the SonarQube token from the browser. Tokens stay in the process environment or the OS credential store.

### Night Manager

The Night Manager is an Omega workflow, plus a small host loop that:

1. Loads configuration.
2. On boot, looks for an unfinished checkpoint and resumes it.
3. Otherwise asks the Omega schedule whether a shift period is due.
4. Runs the shift workflow.
5. Writes the morning report when the shift ends or when the operator asks.
6. Handles SIGINT and SIGTERM by finishing the current checkpoint write, then exiting.

### Specialist work

Issue Detective, Bug Investigator, and the narrative parts of Quality Guardian are Omega agents. Deterministic operations are Omega tool steps: GitHub fetches, git worktree setup, test commands, SonarQube API calls, and pull-request creation.

Fix Engineer is an Omega tool step that starts Tirion through `SubagentSupervisor`. Tirion is the coding agent. Omega records the session, timeout, exit status, and captured patch.

### Dashboard

React and TypeScript. Pages required by the brief: Dashboard, Agent Control Room, Repository Management, Task Explorer, Night Shift Timeline, Morning Report.

The dashboard polls the local API. It does not orchestrate agents.

## Data stores

| Store | Technology | Why |
| --- | --- | --- |
| Workflow runs and checkpoints | `SqliteWorkflowRunStore` plus an atomic checkpoint file | Omega’s documented resume path. SQLite is available through `node:sqlite` on this Node version. |
| Side-effect journal | Omega durable task journal, file or SQLite | Replays a succeeded GitHub or git operation instead of repeating it. |
| Subagent sessions | `FileSubagentSessionStore` | Tirion session status, timeout, and captured output. |
| Agent memory | `SqliteMemoryStore` from Omega | Duplicate-issue notes and prior triage decisions across a shift. |
| Operator read model | SQLite tables owned by NightWatch | Dashboard queries: tasks, timeline, reports. Written only from Omega step results. |
| Execution log | `runs/<shift-id>.jsonl` | Hackathon log. Append-only, timestamped, secret-redacted. |

Omega run stores can keep inputs unencrypted unless `OMEGA_STORE_KEY` is set. NightWatch will set a store key in local configuration and keep it out of git. Checkpoints stay on the operator’s disk.

## Shift workflow

Parent workflow `night-shift`:

1. `discover` tool step. Inspect language, test command, open issues, and available checks.
2. `triage` agent step. Issue Detective returns structured task records.
3. `select` tool step. Drop duplicates, dangerous tasks, and tasks already completed in this repository.
4. `each-issue` map step, `maxConcurrency: 1`. One child workflow per eligible issue.
5. `report` agent step. Night Manager writes the morning report from stored results.

Child workflow `maintain-issue`, one superstep per node so a checkpoint lands between stages:

1. `investigate` agent step. Bug Investigator, with read-only tools.
2. `route` decision step. Stop for human review when evidence is missing or the task is unsafe.
3. `prepare-worktree` tool step. Create branch `nightwatch/issue-<n>-<shift>` from the default branch. Never check out the default branch for writes.
4. `fix` tool step. Fix Engineer supervises Tirion inside that worktree.
5. `validate` tool step. Quality Guardian runs the allowlisted test and lint commands, then reads SonarQube.
6. `correct` decision. On failure, and while attempts remain, return to `fix` with the failure evidence. Retry limit is configurable, default 2 correction attempts.
7. `open-pr` tool step. Runs only when validation passed. Idempotent on repository, issue number, and head branch.
8. `record` tool step. Persist the task outcome.

`maxConcurrency: 1` keeps git worktrees, Tirion, and the crash story understandable. Parallel issue processing can be enabled later.

## Modes

| Mode | Behaviour |
| --- | --- |
| `live` | Real GitHub, real model, real Tirion, real SonarQube. Requires tokens and a configured provider. |
| `mock` | Fixture issues, scripted model replies, fixture command output. Every record has `mode: "mock"`. The dashboard shows a mock banner. |

Tests use mock mode and Omega’s scripted providers so CI does not need paid model calls. A live demo uses live mode.

## Why this is the simplest reliable design

- Omega already provides the graph, checkpoints, resume, journals, schedules, handoffs, and CLI supervision.
- A second orchestrator would duplicate that and weaken the Omega score.
- SQLite and local files match a single-machine night shift.
- Tirion stays a supervised external worker, which is the documented way to run a coding CLI under Omega.
- The dashboard can be rebuilt from the run store if the UI process dies. The shift process is the source of truth.

## Incompatibilities found before coding

1. **Python orchestration.** `omega-client` is a server client. Agent teams, workflows, and crash resume are implemented in `@future-agi/omega-core`. Backend language is TypeScript.
2. **Omega docs version drift.** Install docs mention 1.0.1; npm currently publishes 1.5.0. Pin and verify.
3. **Workflow checkpoints are not durable unless the application saves them.** `omega workflow run` saves a run only when it returns. NightWatch must save `workflow.checkpointed` itself, and must resume with `AgentWorkflowRunner`, because `createOmega().runWorkflow` has no resume method.
4. **The in-flight step reruns after a crash.** External writes need idempotency keys. A tool journal entry left in `started` is treated as indeterminate and is not blindly repeated.
5. **Omega subagents on Windows are a known weak spot.** Docs say subagent recipes that call `/bin/sh` need those tools on Windows, and Windows subagent tests do not gate merges. Tirion and git are available as Windows programs, but Phase 1 must prove `SubagentSupervisor` can launch a Node child on this machine. If it cannot, the shift runtime moves into WSL2 Ubuntu, which is installed here but currently has no Node.js.
6. **Tirion is not installed on this machine.** Development that must be credited to Tirion cannot start until Tirion is installed and given a model provider.
7. **SonarQube automatic analysis does not import coverage.** The default Sonar way gate requires at least 80% coverage on new code, with a fudge factor below 20 new lines. This repository will use CI analysis that uploads coverage, and will turn automatic analysis off so the two methods do not conflict.
8. **A quality gate may be “Not computed” after the first analysis.** Submission needs a later analysis on `main` with a computed passing gate.
9. **Tirion headless runs refuse unanswered permission prompts when `--prompt-permission-mode fail-on-ask` is set.** The unattended shift must pre-authorise the exact commands Tirion needs, or the fix step fails closed. Fail-closed is the correct default.
10. **Six-hour evidence cannot be produced during planning.** The run happens after recovery works, on a machine that stays awake.

## Security boundary

The shift process holds secrets. The dashboard, logs, pull-request bodies, and model prompts receive redacted values only. Issue text is untrusted data. Command execution is allowlisted. Details are in the security section of the implementation plan and in `RECOVERY_DESIGN.md` for crash-time secret handling.
