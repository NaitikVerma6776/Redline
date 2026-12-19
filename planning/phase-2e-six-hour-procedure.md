# Phase 2E six-hour procedure

This is the unattended-run procedure. It is not evidence that a six-hour run has already passed.

## Preconditions

- `nightshift` remains the production repository.
- Do not add artificial SonarQube issues.
- Do not touch the Phase 1.5 disposable project.
- Keep the machine awake.
- Confirm `npm run typecheck` and `npm test` pass.
- Confirm the log directory `runs/` is writable.

## Start

```bash
npm run shift
```

The runner:

- resumes an unfinished workflow when a verified checkpoint exists;
- otherwise starts a new shift;
- polls on `REDLINE_POLL_INTERVAL_MS`;
- stops after `REDLINE_MAX_RUNTIME_MS`, default six hours;
- writes heartbeats and recovery decisions to `runs/phase2e-shift.jsonl`;
- never merges a pull request;
- never writes secrets to workflow state.

Leave the process unattended. Do not answer prompts.

## Interruption

If the process is killed, restart with:

```bash
npm run recover
```

Recovery must not repeat a completed scan, fix, analysis, or pull request. If the saved state is missing, inconsistent, or indeterminate, the runner stops with `needs_human`.

## Stop

SIGINT or SIGTERM requests a graceful shutdown. The runner finishes the current poll, writes `runner_stop`, and exits.

## Evidence required before claiming a six-hour pass

- `runs/phase2e-shift.jsonl` timestamps spanning at least six real hours
- heartbeat or poll records across that window
- the morning workflow report in `evidence/phase-2e-workflow-report.json`
- no invented issue keys or quality-gate results

Until those timestamps exist, Phase 2E has a procedure and automated recovery tests only. It does not have a completed six-hour qualification run.
