# Project comparison scorecard

Access date: 18 December 2026.

Scores use the weights requested for this research. They are judgement scores from the evidence in `hackathon-rules-analysis.md`, `sponsor-technology-research.md`, and `project-ideas.md`. They are not winning probabilities.

A finishable project scores above an impressive project that this laptop and the remaining days cannot make reliable.

## Weights

| Criterion | Weight |
| --- | ---: |
| Alignment with hackathon rules | 15 |
| Tirion integration | 15 |
| Omega integration | 15 |
| Real-world usefulness | 15 |
| Autonomous functionality | 15 |
| Technical feasibility within deadline | 10 |
| Originality and differentiation | 5 |
| Six-hour execution and crash recovery | 5 |
| Demo and presentation potential | 5 |
| Total | 100 |

## Scores

| Idea | Rules | Tirion | Omega | Useful | Auto | Feasible | Original | 6h | Demo | Total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1. Redline | 14 | 14 | 14 | 13 | 13 | 8 | 3 | 5 | 5 | 89 |
| 2. Issue triage desk | 14 | 12 | 14 | 14 | 11 | 6 | 3 | 4 | 4 | 82 |
| 3. Dependency night watch | 13 | 13 | 13 | 13 | 11 | 6 | 2 | 4 | 4 | 79 |
| 6. Pull request babysitter | 13 | 13 | 13 | 12 | 11 | 6 | 3 | 4 | 4 | 79 |
| 4. Flaky test hunter | 13 | 12 | 13 | 12 | 12 | 5 | 3 | 5 | 4 | 79 |
| 5. Docs drift fixer | 12 | 11 | 13 | 11 | 12 | 9 | 2 | 4 | 4 | 78 |
| 12. Coverage gap closer | 13 | 13 | 12 | 12 | 10 | 6 | 3 | 4 | 4 | 77 |
| 7. CI failure investigator | 12 | 11 | 13 | 12 | 11 | 6 | 3 | 4 | 4 | 76 |
| 14. Overnight incident watcher | 12 | 11 | 13 | 11 | 10 | 5 | 3 | 4 | 4 | 73 |
| 15. Alert triage desk | 12 | 10 | 13 | 11 | 11 | 6 | 3 | 4 | 3 | 73 |
| 16. Release readiness clerk | 12 | 10 | 12 | 11 | 10 | 7 | 3 | 4 | 4 | 73 |
| 8. Secret exposure night watch | 11 | 10 | 12 | 13 | 10 | 6 | 3 | 4 | 3 | 72 |
| 11. API contract drift checker | 12 | 11 | 12 | 11 | 10 | 6 | 3 | 4 | 3 | 72 |
| 9. Accessibility night auditor | 10 | 11 | 11 | 11 | 9 | 5 | 4 | 3 | 3 | 67 |
| 13. Config drift checker | 12 | 11 | 12 | 10 | 9 | 4 | 3 | 3 | 3 | 67 |
| 10. License notice clerk | 10 | 8 | 11 | 9 | 10 | 8 | 3 | 4 | 3 | 66 |
| 18. Sensor log night auditor | 6 | 4 | 8 | 7 | 8 | 6 | 3 | 4 | 2 | 48 |
| 17. Clinic appointment packet clerk | 6 | 5 | 8 | 8 | 7 | 5 | 3 | 3 | 2 | 47 |

Ties at 79 are ordered by Tirion and SonarQube fit, then by six-hour honesty. Ties at 73 are ordered by how directly the chore produces a code change that SonarQube can gate.

## Why each score

### 1. Redline — 89

- Rules 14. Official tech-debt chore, Tirion, Omega, SonarQube, six-hour log, and pull-the-plug all fit. One point withheld because the event gate name is still unconfirmed.
- Tirion 14. Runtime code changes can be handed to `tirion --prompt`. One point withheld because Tirion is not installed yet and Vortex cannot be assumed.
- Omega 14. The loop is a workflow with checkpoints, polls, and resume. One point withheld because Windows subagent supervision is a documented weak spot.
- Usefulness 13. Maintainers leave Sonar backlogs. A paid Remediation Agent already exists, so the unattended Free-plan crew is useful without being unique.
- Autonomy 13. Poll, refuse, fix, verify, and report can run without a person. Refusals will be common if the model is weak.
- Feasibility 8. The MVP is one sample repository and a small allowlist. Model quality is the open risk.
- Originality 3. The official page already names this crew. Differentiation is refusal, evidence, and recovery.
- Six-hour 5. Real polls and issue keys fill the log without invented work.
- Demo 5. Issue, Tirion, crash, resume, gate, and morning report fit in three minutes.

### 2. Issue triage desk — 82

- Rules 14 and Omega 14 match Redline. Usefulness 14 is slightly higher because new issues are the first line of the official sample log.
- Tirion 12. Triage and labelling do not need a coding agent. Tirion matters only for simple fixes.
- Autonomy 11 and feasibility 6. Reproducing bugs from issue text is the unreliable step.
- Originality 3. Official idea, and Copilot automations can triage issues where enabled.
- Six-hour 4 and demo 4. Polling is real. A successful fix during the demo window is less certain.

### 3. Dependency night watch — 79

- Rules 13. Official idea, but Free-plan SonarQube Cloud has no Software Composition Analysis, so the vulnerability half needs another source.
- Tirion 13, Omega 13, usefulness 13. The chore is real and the code change is real.
- Autonomy 11 and feasibility 6. Upgrades break tests.
- Originality 2. Dependabot and Renovate already open update pull requests.
- Six-hour 4. Registry polls are real. Successful upgrades may be few.
- Demo 4. One update can be shown if it succeeds.

### 6. Pull request babysitter — 79

- Rules 13. Official idea. Free-plan pull-request analysis works only when the target is `main`.
- Tirion 13 and Omega 13. Failed checks give Tirion a concrete job, and Omega can poll.
- Usefulness 12. Real, and Copilot Agent Merge already covers part of this where enabled.
- Autonomy 11 and feasibility 6. The crew needs a real failing pull request and must not force-push.
- Originality 3.
- Six-hour 4. An empty watch is honest and less impressive.
- Demo 4. A check turning green is clear if the failure is real.

### 4. Flaky test hunter — 79

- Rules 13. Official idea.
- Tirion 12. A flake fix is easy to get wrong.
- Omega 13. Reruns are a good Omega loop.
- Usefulness 12. Real pain.
- Autonomy 12. Detection can run unattended. Acceptance of a fix is the hard part.
- Feasibility 5. Need a real flake and enough reruns.
- Originality 3.
- Six-hour 5. Repeated test runs are genuine overnight work.
- Demo 4. Counts are visible. A trusted fix is harder to show.

### 5. Docs drift fixer — 78

- Rules 12. Developer chore, weaker “code that holds up” story.
- Tirion 11. Documentation edits are real Tirion work and a thinner SonarQube story.
- Omega 13. The organiser walkthrough already shows two agents and resume.
- Usefulness 11. Real, narrower than a code fix.
- Autonomy 12. Comparisons can run unattended.
- Feasibility 9. Highest finish chance among serious developer ideas.
- Originality 2. The organiser published this walkthrough.
- Six-hour 4 and demo 4. Honest and visually quieter than a gated code fix.

### 12. Coverage gap closer — 77

- Rules 13. Sonar way lists a coverage condition, and automatic analysis does not import coverage, so the chore connects to a real gate problem.
- Tirion 13. Test writing is a Tirion job.
- Omega 12. The loop is clear. Omega’s special value is the same as other crews.
- Usefulness 12.
- Autonomy 10. Generated tests are often vacuous.
- Feasibility 6. Needs CI coverage import.
- Originality 3.
- Six-hour 4 and demo 4. Coverage numbers are verifiable.

### 7. CI failure investigator — 76

- Close to the babysitter, with extra reproduction work.
- Rules 12 because it is not a named official idea, though it is a developer chore.
- Feasibility 6 and autonomy 11. Log secrets and local reproduction are the risks.
- Demo 4.

### 14. Incident watcher — 73

- Official idea. Needs a sample service that fails for a reproducible reason.
- Tirion 11 and autonomy 10. Diagnosis can become a text note.
- Feasibility 5.

### 15. Alert triage desk — 73

- Official idea. Grouping without a code change makes Tirion weak, so Tirion scores 10.
- No verified alert source on this machine.
- Demo 3.

### 16. Release readiness clerk — 73

- Feasibility 7. A checklist is finishable.
- Tirion 10 and autonomy 10. Easy to become a script.
- SonarQube can be one real checklist item, which keeps the idea above the license clerk.

### 8. Secret exposure night watch — 72

- Usefulness 13. The chore is serious.
- Rules 11 and demo 3. A safe demo is hard, and history rewriting must stay human.
- Tirion 10. Removal from current files is possible. Safe unattended remediation is not.

### 11. API contract drift — 72

- Real chore. The detector is a contract test, so SonarQube is mainly the gate.
- Feasibility 6 because the sample API and the crew both have to be built.
- Demo 3.

### 9. Accessibility auditor — 67

- Originality 4. Less crowded.
- Rules 10. Weaker fit to the stated developer chore.
- Feasibility 5. Browser automation on this Windows laptop is unproven.

### 13. Config drift checker — 67

- Official idea and platform-engineer audience, so rules score 12.
- Feasibility 4. No verified cluster, and cloud credentials are a poor risk for this deadline.
- Six-hour 3. A fake live environment would not be a real demonstration.

### 10. License notice clerk — 66

- Feasibility 8. Easy to finish.
- Tirion 8 and rules 10. The overnight job barely needs a coding agent or SonarQube.
- Usefulness 9. Narrow.

### 18. Sensor auditor — 48

- Omega can watch a log, so Omega scores 8 and six-hour scores 4.
- Rules 6, Tirion 4, demo 2. The mandatory tools would be attached to a reporting script.
- No sensor source was verified.

### 17. Clinic packet clerk — 47

- Same decorative-integration problem.
- Usefulness 8 for administrators, and rules 6 because the event scorecard is built around developer work, Tirion, and checked code.
- Privacy risk if real records were used. The idea assumes synthetic records only.

## What the scores do not say

- A higher score is a better fit to this hackathon, this deadline, and this laptop.
- Redline’s originality score is low on purpose. The official page already published the idea. The score stays high because the idea matches the Best integration tier and can be finished.
- Docs drift is the low-risk fallback. It is not the top score because judges award 25 points to Tirion and SonarQube and 20 points to the tools working together.
- No idea received a feasibility score of 10. Tirion is not installed, no model API key is set in the process environment, and the six-hour run still has to happen before 23 December 2026 23:59 IST.

## Top five carried forward

1. Redline
2. Issue triage desk
3. Pull request babysitter
4. Dependency night watch
5. Flaky test hunter

Docs drift remains the low-risk alternative in the final recommendation, even though the flaky-test hunter edged it by one point on six-hour honesty.
