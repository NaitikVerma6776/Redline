# Six-hour execution design

Access date: 18 December 2026.

These scenarios describe real unattended work. They do not use invented logs, planted timestamps, or fake SonarQube results.

The qualification rule: start the agents, do not touch them for at least six consecutive hours, and keep a timestamped log. Answering an agent counts as touching it. Source: https://www.wemakedevs.org/hackathons/nightshift

The pull-the-plug demo is a separate recorded test. The organiser blog also treats the restart drill and the six-hour run as separate. Source: https://www.wemakedevs.org/blogs/how-to-build-agents-that-pick-up-after-a-crash

Open-source Omega does not wake itself. The running process owns the interval loop, or an external scheduler calls the due-run check. Source: https://docs.futureagi.com/docs/omega/orchestration/scheduling-and-queues/

## Shared rules for every design

- One shift id, written at start.
- Every log line has a timestamp from the machine clock.
- A poll that finds no new work still records the query and the result count.
- Secrets are not written to the log.
- The process does not prompt for input.
- Tirion runs with `--prompt-permission-mode fail-on-ask` and a timeout.
- A failed external call is retried a small fixed number of times, then recorded as failed.
- HTTP 429 from SonarQube or GitHub waits and retries. SonarQube documents 429 for rate limits. GitHub documents waiting until the reset time.
- Duplicate prevention uses a ledger key: issue key, pull request number plus head SHA, or package plus target version.
- On restart, the process resumes the saved Omega checkpoint. It does not start a new shift unless no checkpoint exists.
- The morning report is written from the ledger. It includes failures.

## Redline: recommended six-hour scenario

### What starts the run

A person starts one command, confirms the log file is being written, and leaves. The command creates the shift id, loads any unfinished checkpoint, and enters the loop.

The target is a public sample repository created during the hackathon. Before the run, that repository has been analysed by SonarQube at least twice, so the gate is computed. The first analysis can leave the gate “Not computed”. Source: https://docs.sonarsource.com/sonarqube-cloud/standards/managing-quality-gates/introduction-to-quality-gates

### Stages

| Window | Work |
| --- | --- |
| Start | Write `shift_started`, repository, commit SHA, Sonar project key, and gate name read from the API or the project page |
| Each poll | Issue Reader fetches open issues. The log records the count and the issue keys |
| Judge | Each new issue is accepted or refused. The refusal reason is logged |
| Fix | For one accepted issue, create a worktree, checkpoint, then start Tirion |
| Verify | Run tests. Push the branch only if tests pass. Wait for SonarQube. Read the gate |
| Propose | Open a pull request only if tests passed and the gate status is `OK`. Do not merge |
| Refuse late | If tests fail or the gate is not `OK`, allow one Tirion correction. Then stop and record the failure |
| Idle poll | If every open issue is already in the ledger, log `no_new_work` |
| End | After six hours, finish the current step if it is short, write the morning report, and exit |

The crew does not need to fix every issue. It needs to keep working and leave evidence.

### Agent communication

The workflow state carries the issue key, rule, file, line, worktree path, Tirion outcome, test result, and gate status. Agents do not share a chat transcript as the system of record. The checkpoint and the ledger are the system of record.

### Persistence

- Checkpoint after each workflow step.
- Ledger entry when an issue is first seen, when it is refused, and when a pull request is opened.
- Tirion `result-json` saved beside the log.
- Test output saved to a file named by shift id and issue key.

### Errors and retries

| Failure | Handling |
| --- | --- |
| SonarQube timeout or 429 | Retry up to three times with backoff. Then log and wait for the next poll |
| GitHub 403 or 429 | Stop writes. Log the reset time. Retry reads on the next poll |
| Tirion exit 1 | Save the result. Do not open a pull request |
| Tirion exit 75 | Log connection loss. Inspect the worktree before one retry |
| Tirion exit 143 | Log timeout. Treat the worktree as dirty and do not push it |
| Tests fail | One correction attempt. Then refuse |
| Gate `ERROR` or `NONE` | Do not open the pull request. `NONE` can mean the gate was not computed |
| Model refusal or empty patch | Record and move to the next issue |

### Duplicate prevention

- Ledger key: Sonar issue key plus the target commit SHA.
- Branch name includes the issue key.
- Before creating a pull request, list open pull requests for that branch.
- Before pushing, compare the worktree with the remote branch.

### Interruption and resume

If the process is killed during Tirion:

1. The last checkpoint still names the fix step as unfinished.
2. Restart loads that checkpoint.
3. Omega will run the unfinished step again.
4. The fix step first looks for a Tirion result file and a worktree diff.
5. If Tirion already finished, the step returns that result and does not start Tirion again.
6. If the journal says the step is indeterminate, the crew inspects the worktree, logs `journal_indeterminate`, and continues under a new journal run id.
7. Finished earlier steps, including the issue poll, do not run again.

If the process is killed after the pull request was opened, resume sees the ledger entry and skips creation.

### What the morning evidence contains

- Start and end timestamps at least six hours apart.
- Poll counts.
- Issue keys refused, with reasons.
- Issue keys attempted, with Tirion status, test result, gate status, and pull request URL if one exists.
- Any crash and resume, if one happened during the qualification run. A crash is not required during the six-hour run. It is required in the demo.
- Gate status of the hackathon repository’s `main`, with the commit SHA.

## Issue triage desk

Start by polling the sample repository’s issues. During the six hours, triage each new or previously unseen issue once. Reproduction runs only allowlisted commands. Tirion runs only when reproduction fails in the expected way.

Persist seen issue numbers and `updated_at`. On resume, skip issues already recorded. Before commenting, search for the crew’s marker text.

The honest empty case is a poll that finds no new issues. The log records that. It does not invent issues.

Risk: if the only issues were created by the team immediately before the run, the report must say the repository started with those issues.

## Pull request babysitter

Start by listing open pull requests targeting `main`. Each poll reads check status. A red check is diagnosed once per head SHA. Tirion pushes at most one fix commit per attempt, and at most two attempts.

Persist pull request number, head SHA, and attempt count. On resume, if the head SHA changed, discard the old diagnosis. If the fix commit is already the head, do not push again.

The honest empty case is six hours of green or unchanged pull requests. That log is valid and weak. The design therefore needs a real failing pull request that exists before the run, with the failure left in place.

## Dependency night watch

Start by reading the manifest and lockfile. Query the registry for direct dependencies. Select one patch or minor update. Hand the edit to Tirion. Install and test. Open a pull request only if tests and the gate pass.

Persist package name and target version. On resume, reuse the branch for that pair. If install was interrupted, run install again.

The six-hour loop rechecks the registry hourly and records versions that were already current or skipped as major updates.

## Flaky test hunter

Start the suite and append each test’s result. Continue until the six hours end or a written run count is reached. A test is a flake candidate only when the ledger contains both pass and fail for the same commit.

Tirion runs only after that evidence exists. The fix is accepted only after further reruns of that test stay green and the full suite passes.

Persist the ledger after every suite run. On resume, continue at the next run index. Repeat a suite run that did not finish.

This is the cleanest six-hour workload. It is not the recommended project, because a trusted fix is less likely before the deadline.

## What not to do

- Do not write log lines for work that did not happen.
- Do not edit timestamps.
- Do not run the six-hour qualification in mock mode and submit it as a live run.
- Do not answer a prompt during the six hours.
- Do not merge pull requests to make the morning report look finished.
- Do not start the qualification run on a sleeping laptop.
