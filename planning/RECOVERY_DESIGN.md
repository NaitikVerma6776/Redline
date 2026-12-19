# Recovery design

The pull-the-plug test is a qualification requirement. Judges may kill the process themselves. Recovery uses Omega checkpoints, Omega journals, and idempotent external operations.

## What “done” means

A task is complete only when its terminal record is in the task ledger and the workflow checkpoint lists that step as finished.

Started is not complete. A push, a test run, or a pull-request call is complete only after NightWatch has stored the external system’s response.

## Checkpoint contract

Omega takes a workflow checkpoint after each superstep and keeps it in memory. NightWatch persists it.

Rules:

- One node per superstep in the issue workflow, so a finished stage is not grouped with an unfinished stage.
- The saver writes to a temporary file and renames it. A kill during the write leaves the previous checkpoint intact.
- The runner awaits the saver. The next stage does not start until the checkpoint is on disk.
- The checkpoint file includes `shiftId`, workflow id, and the Omega checkpoint.
- Completed node outputs stay in `checkpoint.state`. Resume restores them. Finished nodes do not run again.

Known Omega limit: the node that was running at kill time runs again. If that node shared a superstep with another node, both run again. NightWatch avoids that by using one node per superstep for side-effecting stages.

## Resume algorithm

On process start:

1. Read `data/active-shift.json`.
2. If it names an unfinished shift, load that shift’s checkpoint.
3. If the checkpoint’s next nodes are non-empty, log `recovered` with the completed nodes and the next node, then call `runner.resume`.
4. If the checkpoint says the workflow finished, mark the shift complete and do not run it again.
5. If there is no checkpoint and the ledger says the shift finished, start nothing.
6. If the checkpoint is missing and the ledger says the shift was running, stop and mark the shift `needs_human`. Do not guess.

Completed issue numbers are stored in the ledger. The select step removes them before the map step. A resumed map step also relies on Omega’s rule that a resumed map re-runs only children that did not succeed.

## Crash points

| Crash during | What is already saved | What resume does | Duplicate guard |
| --- | --- | --- | --- |
| Issue processing | Checkpoint after triage, or after the previous issue’s child workflow | Continues at the unfinished issue. Finished issues stay finished. | Ledger key `repo + issue + shift`. |
| Code modification | Checkpoint after worktree preparation. Tirion may have edited files. | Re-enters the fix step. Reuses the worktree and branch. | Branch name is deterministic. Diff is recomputed from git. |
| Test execution | Checkpoint after the fix step, including the patch hash. | Re-runs tests. Test runs are read-only with respect to GitHub. | A new test result replaces the incomplete attempt. The previous attempt stays in history. |
| Quality validation | Test output may be stored while SonarQube is still pending. | Re-queries SonarQube. Does not treat a missing gate as a pass. | Analysis is keyed by commit SHA. |
| Pull-request creation | Validation approval is checkpointed. The create call may have succeeded. | Looks up an existing pull request for the head branch before creating one. | Idempotency key and GitHub lookup. |

## Journal behaviour

Omega’s tool journal replays a call that already succeeded under the same run id, tool name, and arguments.

If the process died after the external effect and before the journal recorded success, the entry stays `started`. Omega refuses to execute that call again, because the effect is indeterminate.

NightWatch handling of `started`:

1. Inspect the external system.
2. If the effect is present, write the observed result into the task ledger and continue under a new journal run id for the remaining steps.
3. If the effect is absent, continue under a new journal run id and perform the operation once.
4. If inspection fails, mark the task `needs_human` and leave the journal entry untouched.

This matches the documented limit: check the effect, then continue under a new run id.

## Idempotency keys

```text
nightwatch:<shiftId>:<owner>/<repo>:issue-<n>:<operation>
```

Operations: `worktree`, `commit`, `push`, `pull-request`, `sonar-poll`.

GitHub pull-request creation sends the key in the NightWatch ledger and checks for an existing open pull request with the same head branch. GitHub’s REST API does not provide a universal idempotency header for pull-request creation, so the lookup is the guard.

## Worktree recovery

Branch name:

```text
nightwatch/<shiftId>/issue-<n>
```

On resume of `fix`:

- If the worktree exists and `HEAD` is that branch, continue in it.
- If the branch exists remotely and the worktree is gone, recreate the worktree from the remote branch.
- If neither exists, create the branch from the recorded base SHA.
- If the worktree has uncommitted changes and Tirion’s session did not finish, keep the changes and let the resumed Tirion session inspect `git status`. The investigation report is passed again. The log records that the fix step was retried.

The default branch is only read. NightWatch never commits to it.

## Stalled work

- Each step has `timeoutMs`.
- The host loop writes `updatedAt` on each checkpoint.
- A shift whose checkpoint is older than the stall threshold, and whose process is gone, is resumed on the next start.
- A shift whose process is still alive is left alone. The dashboard shows the current step and its start time.

## Retry limits

- Transient tool failures: at most 3 attempts, with the Omega step retry settings.
- Tirion correction attempts after a failed validation: at most 2, then `needs_human`.
- SonarQube poll: bounded wait, then `needs_human` if the analysis never appears.
- A non-retryable failure, such as a missing permission, fails immediately.

Retries are recorded on the task history with attempt number, error, and timestamp.

## Graceful shutdown

SIGINT and SIGTERM set a drain flag. The current superstep is allowed to checkpoint. No new issue starts. The log records `shutdown`.

SIGKILL, closing the terminal, or power loss skip that handler. The next start uses the resume algorithm.

## Recovery drill

The drill is a real process kill, not a simulated status flag.

1. Start a shift against the fixture repository in mock mode, with a pause after the investigate checkpoint.
2. Wait until the log shows investigate completed and fix is next.
3. Kill the process. On Windows, `Stop-Process -Force`. On Unix, `SIGKILL`.
4. Start `nightwatch recover`.
5. Assert from the new log:
   - investigate does not run again;
   - fix starts;
   - the side-effect counter for investigate stays unchanged;
   - the final task record exists once.

Repeat the drill at fix, validate, and pull-request creation. Pull-request creation in the drill uses a local fake GitHub server in tests, and a real repository only in the recorded demo when credentials are present.

## What the log must show

```text
2026-12-22T03:12:04.118+05:30 shift=ns_01 event=checkpoint step=investigate status=completed next=fix
2026-12-22T03:12:09.440+05:30 shift=ns_01 event=process_exit reason=signal
2026-12-22T03:13:01.002+05:30 shift=ns_01 event=recovered completed=discover,triage,investigate next=fix
2026-12-22T03:13:01.440+05:30 shift=ns_01 event=step_start step=fix issue=12
```

The recovery line is written by the new process after it reads the checkpoint. It is not prewritten.

## Six-hour run

The six-hour run starts only after the recovery drill passes. The machine stays awake. The process polls on the configured interval, writes heartbeats, and handles whatever real or fixture work the configured mode provides.

If the run is in mock mode, the log and the report say `mode=mock`. A mock run can prove unattended execution and recovery. It does not count as real GitHub maintenance.

The committed log is the file the process appended during the run. Gaps, crashes, and failures stay in the file.
