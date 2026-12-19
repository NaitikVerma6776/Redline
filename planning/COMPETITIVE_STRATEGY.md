# Competitive strategy

NightWatch AI is built for the Night Shift prize **Best use of both tools**. Qualification is binary. Scoring rewards a system where Omega keeps the work going and Tirion plus SonarQube decide whether a code change is allowed to leave the night shift.

## What the event actually requires

Sources: [Night Shift](https://www.wemakedevs.org/hackathons/nightshift), [Rules](https://www.wemakedevs.org/hackathons/nightshift/rules).

A project is judged only when all of these are true:

1. The project was built with Tirion, the repo is connected to SonarQube Cloud, and the quality gate passes on `main`. The gate cannot be changed or weakened.
2. The agents run on Omega and work unattended for at least 6 hours, with a log.
3. The pull-the-plug test works: stop the process mid-job, start it again, and unfinished work continues without repeating finished work.
4. The demo video is 3 minutes or less and shows Tirion, the agents, and the pull-the-plug test.
5. The repo is public, has an open-source licence, a README, and no committed secrets.
6. Code, agents, and the SonarQube project are created during the hackathon (17–23 December 2026). Planning beforehand is allowed.
7. Faked logs, staged demos, or recycled projects are disqualification.

Hackathon window: 17 December 2026 00:01 IST through 23 December 2026 23:59 IST.

## Scorecard

| Criterion | Points | What a winning NightWatch entry shows |
| --- | --- | --- |
| Tirion and SonarQube | 25 | Tirion writes the project. SonarQube finds real issues in this repo. Those issues are fixed in commits. The gate passes on a non-trivial codebase. |
| Omega | 25 | Five named agents, real handoffs, saved progress, no repeated finished work, a readable long-run log. |
| Both tools together | 20 | **Best** tier: every code change is handed to Tirion, and a pull request opens only after SonarQube and tests pass. Nothing is merged automatically. |
| Real-world usefulness and trust | 20 | A maintainer can leave this running. Reports separate completed work from attempted work. Failures are visible. |
| Demo video | 10 | Under 3 minutes. Tirion, the live agents, the crash resume, the morning report, the passing gate. |

Tie-break: higher “work together” score.

The event’s own ladder:

- **Good:** built with Tirion, runs on Omega.
- **Better:** Omega agents read SonarQube results and act on them.
- **Best:** Omega agents hand every code change to Tirion, and nothing is treated as deliverable until SonarQube passes it.

NightWatch targets the Best tier. The Fix Engineer does not edit files itself. It supervises Tirion. The Quality Guardian reads actual test output and the SonarQube quality-gate API. The Night Manager opens a pull request only after that gate passes, and never merges.

## Product bet

The chore is GitHub maintenance: triage, duplicate detection, investigation, a minimal fix, regression tests, quality checks, and a morning report. This matches the official “Issue triage desk” idea and goes further by closing the loop through Tirion and SonarQube.

Trust is the product. A patch is successful only when:

- the investigation cites files, commands, and output;
- tests actually ran and their output is stored;
- SonarQube returned a gate status for that change;
- the pull request is open and unmerged.

Mock mode exists for demos without network or model keys. The UI, logs, and reports label mock results as mock. Mock output is never presented as GitHub work.

## How each judging point is earned

### Tirion and SonarQube (25)

- Install Tirion and use it as the coding agent for implementation after this planning pass.
- Connect Tirion to the project’s SonarQube Cloud project so Guide / Verify / Solve runs while Tirion edits.
- Record SonarQube findings from this repo, the commits that fixed them, and the passing gate on `main`.
- Keep evidence under `evidence/sonarqube/` with analysis timestamps and gate status. Do not invent findings.
- At runtime, Quality Guardian calls SonarQube Cloud for the target repository’s analysis of the fix branch or pull request, and rejects the patch when the gate is not `OK`.

### Omega (25)

- Implement the night shift as an Omega workflow, with agent steps, tool steps, decision steps, and a map step over issues.
- Save every `workflow.checkpointed` event to disk before the next step starts, following cookbook recipe 39.
- Resume with `AgentWorkflowRunner.resume`. Do not call `run` again after a crash.
- Journal GitHub side effects and use idempotency keys for branch push and pull-request creation.
- Run the shift on an Omega interval schedule. The open-source CLI has no internal clock, so the NightWatch process calls the same due-check Omega documents for `omega durable-task due-run`.
- Write a timestamped JSONL log under `runs/`.

### Integration (20)

- Omega’s Fix Engineer step launches `tirion --prompt` through Omega’s subagent supervisor (`SubagentSupervisor`, cookbook 52).
- Tirion receives the investigation report, the allowed file scope, and the instruction to add a regression test.
- After Tirion exits, Quality Guardian runs tests and queries SonarQube. A failed gate returns the task to Tirion for a limited correction attempt.
- A pull request is created only after tests pass and the quality gate is `OK`. Merge is never called.

### Usefulness and trust (20)

- Eligible tasks are a narrow class: reproducible bugs and small, well-scoped fixes in a repository the operator is allowed to modify.
- Ambiguous, security-sensitive, dependency-upgrade, and large refactors are marked for a human.
- The morning report lists examined, categorised, investigated, attempted, validated, failed, interrupted, recovered, and human-review items separately.
- Every conclusion links to stored evidence.

### Demo (10)

Three-minute structure is in `DEMO_PLAN.md`. The centre of the video is the crash and resume, with the log showing the last completed step and the next step starting.

## What we will not do

- We will not build a custom orchestrator and describe it as Omega.
- We will not treat a model’s claim of success as a test result.
- We will not merge pull requests, deploy, or push to the default branch.
- We will not fabricate a six-hour log. The six-hour run starts only after the recovery path works, and the log is committed only after the run actually finishes.
- We will not weaken SonarQube rules or switch the project to a custom gate.

## Scope control

If a feature threatens the core loop, it is deferred. The core loop is:

discover → triage → investigate with evidence → Tirion fix on an isolated branch → tests → SonarQube → open pull request → morning report → survive a crash.

Deferred unless the core loop is already reliable:

- Slack or Discord delivery of the morning report.
- Multi-repository fleets.
- Dependency upgrades.
- Automatic issue labelling on GitHub.
- Docker isolation, unless local sandboxing proves insufficient on the demo machine.

## Evidence the judges can inspect

| Claim | Where it lives |
| --- | --- |
| Tirion built the project | Demo footage, Tirion session notes in `evidence/tirion/` |
| SonarQube gate passes | SonarQube Cloud project link, `evidence/sonarqube/` |
| Omega ran the agents | Workflow run records, handoff chain, checkpoints under `.omega/` and `runs/` |
| Crash recovery | Recovery drill log showing completed steps were not repeated |
| Six-hour unattended run | `runs/` timestamps spanning at least six hours, written by the running process |
| Useful output | Pull requests, investigation reports, morning report that includes failures |
