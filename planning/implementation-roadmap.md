# Implementation roadmap

Access date: 18 December 2026.

This roadmap starts only after the project recommendation is approved. It does not authorise code by itself.

Deadline: 23 December 2026, 23:59 IST. Source: https://www.wemakedevs.org/hackathons/nightshift/schedule

Today is 18 December 2026. The six-hour run, video, gate, and form must all finish before the deadline.

## Gate 0. Approval and blockers

Do these before product code:

1. Approve Redline, or name a different shortlisted project.
2. Install Tirion with the Windows installer from the Tirion docs. Source: https://www.tirioncode.com/docs/
3. Choose a model for Tirion and for Omega. Do not assume `qwen2.5-coder:1.5b` can carry unattended fixes.
4. Create the public GitHub repository during the hackathon window.
5. Import it into SonarQube Cloud and record the assigned quality gate.
6. Run one headless `tirion --prompt` command in the repository and save the result.
7. Prove that the Node process can start that Tirion command on this Windows machine.

If step 6 cannot produce a usable code edit by 21 December, stop and switch to the docs-drift fallback.

## Gate 1. Sample target and analysis

- Create a small public sample service with real tests.
- Add CI analysis if the assigned gate needs coverage. Automatic analysis does not import coverage. Source: https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/automatic-analysis
- Run analysis twice so the gate is computed.
- Record real open issue keys. Do not invent them.

The sample may contain ordinary defects. The README should say the repository is a sample created for the hackathon.

## Gate 2. Omega crew

Build with Tirion, in this order:

1. Timestamped log under `runs/`.
2. Checkpoint save and resume, following the Omega crash-recovery how-to.
3. SonarQube issue reader.
4. Allowlist and refusal ledger.
5. Tirion supervisor in a worktree.
6. Test runner and gate reader.
7. Idempotent branch push and pull-request open. No merge.
8. Morning report from the ledger.
9. Interval loop for the six-hour shift.

Use the Omega packages the hackathon names. Do not install packages from the `@omega` npm scope. Source: https://www.wemakedevs.org/hackathons/nightshift

Record the installed Omega version. npm showed `1.5.0` on 18 December 2026. The installation docs still mention `1.0.1`.

## Gate 3. Recovery proof

- Kill the process during a real Tirion step.
- Restart and show that the finished poll is not repeated.
- Show that a pull request is not opened twice.
- Keep the raw log.

This drill is for the demo. It is separate from the six-hour qualification run.

## Gate 4. Repository quality

- README: what the agents do, how to run them, and every coding tool used.
- Open-source licence.
- `.env.example` with empty secrets.
- `main` passes the assigned gate.
- Fix real SonarQube findings in the hackathon repository. The Tirion score says the gate must pass on real code, not a nearly empty repository.

Do not change or weaken the gate.

## Gate 5. Qualification run

- Disable sleep on the laptop.
- Start the shift and leave it for at least six hours.
- Do not answer prompts.
- After the run, commit the log, or store it where the submission requires. The overview says to save it in `runs/`.
- Write the morning report from that log.

Start this run on 22 December if the dry run already passed. A failed run needs time for a second attempt.

## Gate 6. Demo and submission

Video, 3 minutes or less:

1. What Redline does, and the morning artifact.
2. Tirion building the project.
3. Agents at work on a real issue.
4. Pull-the-plug and resume.
5. SonarQube gate.
6. Morning report, including a failure or refusal.

Then submit the repository, SonarQube link, log, video, and feedback form.

Social posts and starring Omega are only for the bonus prizes.

## Day sketch

| Day | Outcome |
| --- | --- |
| 18–19 December | Approval, Tirion, model, repository, SonarQube import, headless proof |
| 20 December | Workflow, issue reader, Tirion fix path, tests, gate |
| 21 December | Resume, idempotent pull requests, morning report, dry run. Fallback decision if fixes fail |
| 22 December | Six-hour run, gate fixes, README |
| 23 December | Second run only if needed, video, form, submit before 23:59 IST |

## Out of scope unless the MVP is already stable

- Dashboard
- Slack or email
- Multiple repositories
- Vortex
- Automatic merge
- Dependency updates, issue triage, and flake hunting in the same crew

## Existing files

The workspace already contains earlier NightWatch notes and Omega probe scripts. After approval, keep any probe that still helps the recovery drill, and do not present that probe as Redline. Product implementation should be done with Tirion. List Cursor in the README if it remains one of the tools used.

## Phase 2 status

Phase 2A is recorded in `phase-2a-core-adapters.md`. Core configuration and real adapters for Omega, SonarQube Cloud, Tirion, GitHub, and isolated git worktrees are in place.

Phase 2B scans `NaitikVerma6776_nightshift` and writes `evidence/phase-2b-scan-report.json`. An empty issue list is a successful scan.

Phase 2C fixes an eligible scanned issue in an isolated worktree. Production currently has zero eligible issues, so no production fix is started.

Phase 2D re-runs tests, commits on the isolated branch, waits for SonarQube analysis, and opens an unmerged pull request only after the quality gate is `OK` and the original issue is resolved. If the production scan has zero eligible issues, `npm run propose` exits successfully without creating a branch or pull request. The dashboard and six-hour scheduler are not part of this phase.

SonarQube Cloud Free automatic analysis does not analyse a standalone non-main branch. Live pull-request creation therefore remains blocked until a real eligible issue exists and SonarQube returns an analysis for the fix. A mocked Phase 2D test is not a live end-to-end demonstration.

Phase 2E adds persistent workflow state, Omega checkpoint recovery, bounded retries, duplicate-run protection, and an unattended runner. The six-hour qualification procedure is documented in `phase-2e-six-hour-procedure.md`. That run has not been executed yet.

Phase 2F adds a read-only local dashboard. It displays persisted workflow state, evidence, recovery events, and safety indicators. It does not orchestrate agents or change repository state.
