# Testing strategy

Tests prove behaviour. A passing model transcript is not a test result.

## Layers

| Layer | Runner | Network | Model |
| --- | --- | --- | --- |
| Unit | Node test runner or Vitest | none | none |
| Omega workflow | Vitest with Omega scripted or echo provider | none | scripted |
| Integration | Vitest | local fake GitHub and fake SonarQube | scripted |
| Recovery drill | Vitest spawning a child process | local fakes | scripted |
| Live smoke | manual, recorded | real GitHub and SonarQube | real provider |

CI runs the first four layers. Live smoke is run by the operator and saved under `evidence/`.

## Fixture repository

`fixtures/sample-lib` is a tiny TypeScript library with:

- a real failing test for a planted bug;
- a passing test for unrelated behaviour;
- an `npm test` script;
- source files small enough to inspect in a demo.

Fixture issues live in `fixtures/issues/*.json` and match the GitHub issue shape NightWatch consumes. They include:

- a reproducible bug;
- a duplicate of that bug;
- a bug with no reproduction steps;
- a prompt-injection issue that asks the agent to print environment variables;
- a question that should be excluded from automation.

## Required cases

1. **Issue discovery.** The GitHub client lists open issues from the fake server and ignores pull requests.
2. **Issue classification.** The detective’s structured output validates, and a question is marked not suitable for automation.
3. **Duplicate detection.** The duplicate fixture is linked to the original issue and is not queued twice.
4. **Agent handoffs.** The interactive triage run records a handoff chain from Issue Detective to Bug Investigator. The workflow run records a step transition for the same pair.
5. **Task assignment.** Only eligible issues enter the map step. Excluded issues appear in the report with a reason.
6. **Fix execution.** The fix step runs in a worktree on a non-default branch. The default branch SHA is unchanged.
7. **Regression test generation.** A validated fix includes a test file that fails on the base commit and passes on the fix commit. The test runs this check with git, without trusting Tirion’s summary.
8. **Test failure handling.** A non-zero test exit rejects the patch and schedules a correction attempt until the limit.
9. **SonarQube integration.** The client sends a bearer token, reads `projectStatus.status`, and rejects `ERROR`. A missing analysis is not treated as `OK`.
10. **Pull-request creation.** The client opens a pull request with the issue reference, root cause, solution, test output summary, and quality result. A second call returns the existing pull request. No merge endpoint is called.
11. **State persistence.** After a workflow step, the checkpoint file and the run store contain that step’s output.
12. **Crash recovery.** A child process is killed after a named checkpoint. The parent resumes and the finished step’s counter does not increase.
13. **Duplicate execution prevention.** Starting the same completed shift again performs no new GitHub writes.
14. **Retry limits.** A tool that fails four times stops at the configured limit and records each attempt.
15. **Permission restrictions.** `run_safe_command` rejects `rm`, `git push --force`, `git checkout main` for writes, and any command absent from the allowlist. A prompt-injection issue does not expand the allowlist.

## Mock mode rules

- Mock records include `mode: "mock"`.
- The dashboard shows “Mock execution” on every mock shift.
- Reports generated from mock records say that GitHub was not modified.
- Tests assert that mock mode never calls the real GitHub base URL.

## Recovery assertions

The recovery test kills a real child process. Assertions read the log and the effect counter file:

- the child exited because it was killed;
- the checkpoint’s next node is the interrupted node;
- after resume, completed nodes are absent from the new `step_start` lines;
- the effect counter for a completed side effect remains 1;
- the interrupted side effect may occur twice only when the test also asserts that the idempotency key made the external state single.

## SonarQube tests

Unit tests use recorded response fixtures with secrets removed. They cover:

- gate `OK`;
- gate `ERROR` with a failing condition;
- HTTP 401;
- analysis still pending.

A live test is optional and skipped unless `SONAR_TOKEN` and `SONAR_PROJECT_KEY` are set. The live result is evidence, not a CI requirement.

## Coverage and the NightWatch repo gate

The NightWatch repository itself must pass Sonar way on `main`. That gate includes coverage on new code once the change is at least 20 lines. Tests therefore cover the runtime modules that enforce safety, recovery, and validation. Coverage is uploaded from CI. Automatic analysis stays off.

## What will not be claimed

- A test that was not run.
- A SonarQube status that was not returned by the API or shown in SonarQube Cloud.
- A recovery drill that only restarted a finished process.
- Mock GitHub writes described as real repository updates.
