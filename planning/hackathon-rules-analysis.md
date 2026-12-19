# Hackathon rules analysis

Access date for every source in this file: 18 December 2026.

This document records what the official Night Shift pages say, how a project can satisfy each requirement, how a judge could check it, and what can disqualify an entry. Where the public pages leave a point unsettled, it is marked **Requires organiser clarification**.

## Sources

| Source | URL | What it establishes |
| --- | --- | --- |
| Night Shift overview, prizes, qualification, scorecard, FAQ | https://www.wemakedevs.org/hackathons/nightshift | Event purpose, mandatory tools, submission items, judging |
| Rules | https://www.wemakedevs.org/hackathons/nightshift/rules | Nine numbered rules |
| Schedule | https://www.wemakedevs.org/hackathons/nightshift/schedule | Start, deadline, winner timing |
| Resources | https://www.wemakedevs.org/hackathons/nightshift/resources | Setup links; the fetched page listed Tirion resources and a Getting help heading |
| Organiser update on Vortex | https://t.me/wemakedevs/2893 | Vortex access is no longer required; SonarQube Cloud import is enough for the submission gate |
| Crash-recovery walkthrough by the organiser | https://www.wemakedevs.org/blogs/how-to-build-agents-that-pick-up-after-a-crash | Practical interpretation of checkpoint, resume, and honest reports. This is a blog, not the rules page. |
| Sonar way quality gate | https://docs.sonarsource.com/sonarqube-cloud/standards/managing-quality-gates/introduction-to-quality-gates | Default gate name and conditions |
| Automatic analysis | https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/automatic-analysis | Coverage is not imported by automatic analysis |

## Event frame

Verified:

- Online hackathon, 17 December 2026 00:01 IST through 23 December 2026 23:59 IST.
- Sponsors: Sonar and Future AGI.
- The stated job is a small team of agents that does a boring developer chore overnight, written with Tirion and run on Omega.
- Planning before the start is allowed. Code, agents, and the SonarQube project must be created during the hackathon.
- Solo or teams of up to 4. Each person may be on one team. Every member registers.
- A project that uses only one of Tirion or Omega cannot win a prize.
- The overview says to save the six-hour log in a `runs/` folder.
- The overview’s demo description says the video should show Tirion building the project, the agents at work, and the pull-the-plug test.
- The qualification checklist requires the feedback form as part of being judged.

Reasonable assumption:

- The overview and FAQ frame the chore as a developer job: issues, packages, flaky tests, docs, pull requests, alerts, config drift. The numbered rules do not literally forbid a non-developer chore. A non-developer project would still have to use Tirion, Omega, and SonarQube in a way judges can score. That is a poor fit for this scorecard.

## Mandatory requirement checklist

### R1. Built with Tirion

- **Meaning.** Tirion is the main tool used to write the project. Other coding tools are allowed if the README lists them. Source: rules item 3; FAQ “Can I use other AI coding tools?”
- **How to satisfy it.** Install Tirion, plan and implement in Tirion, and keep evidence: session notes, commits made from Tirion work, and demo footage of Tirion editing the repo.
- **How judges can verify.** The demo must show Tirion. Sonar judges the combined Tirion and SonarQube score. The README lists any other tools.
- **Disqualification risk.** A project written mainly in another agent, with Tirion opened only for the video, fails the “built with Tirion” qualification. The rules do not define a percentage of keystrokes. **Requires organiser clarification** if a team used another IDE for part of the work.

### R2. Agents run on Omega

- **Meaning.** The autonomous crew runs on Omega, Future AGI’s agent framework. Source: rules item 3; qualification step.
- **How to satisfy it.** Implement agents, handoffs, persistence, and resume with documented Omega APIs. Do not build a separate orchestrator and label it Omega.
- **How judges can verify.** Code inspection, run logs, and the pull-the-plug test. Future AGI judges the Omega score. Top finalists may have the pull-the-plug test run by judges.
- **Disqualification risk.** Mentioning Omega in the README without running the agents on it.

### R3. SonarQube connection and passing quality gate on main

- **Meaning.** The repo is connected to SonarQube, and `main` passes the event’s quality gate. The gate cannot be changed or weakened. Source: rules item 5; submission item 2.
- **How to satisfy it.** Public GitHub repo, SonarQube Cloud signup with GitHub, import the repo, keep the assigned gate, fix findings until `main` passes. Organiser update: Vortex is not required for this submission step.
- **How judges can verify.** SonarQube Cloud project link and the gate status on `main`.
- **Disqualification risk.** Failing gate, private repo, weakened gate, or a nearly empty repo. The Tirion score specifically says the gate must pass on real code, not a nearly empty repo.
- **Requires organiser clarification.** The rules say “the event’s SonarQube quality gate” and do not name it. SonarQube Cloud’s default for a new project is the built-in **Sonar way** gate. A second built-in gate, **Sonar way for agentic AI**, exists and is recommended by Sonar for agent-written code, but it is not the default. Confirm which gate judges will open.

### R4. Six-hour unattended run with a log

- **Meaning.** Start the agents and do not touch them for at least six consecutive hours during the hackathon. The log must show timestamps. If agents stop to ask a question, answering counts as touching them. Source: rules item 6; FAQ.
- **How to satisfy it.** One process, persistent state, timestamped log in `runs/`, no interactive prompts during the window. The log must be produced by the running system.
- **How judges can verify.** Read the committed log. Faked logs are explicit disqualification. Source: rules item 9.
- **Disqualification risk.** Edited timestamps, staged activity, or a run that needed a person to continue.
- **Requires organiser clarification.** Whether a run that finds no new work, and only writes real heartbeats and poll results, still counts as “worked on their own.” The FAQ requires unattended execution and timestamps. It does not say the agents must complete a minimum number of fixes.

### R5. Pull-the-plug test

- **Meaning.** Stop the program in the middle of a job, start it again, and the agents continue from the last saved step without redoing finished work. Show this in the demo. Source: qualification step; FAQ.
- **How to satisfy it.** Persist checkpoints with Omega’s documented resume path. Make external writes idempotent. Demonstrate a real kill and resume.
- **How judges can verify.** Demo video. For top finalists, judges may run the test themselves.
- **Disqualification risk.** A restart that begins the job again. A staged video that does not match the logs.

### R6. Public repository, licence, README, no secrets

- **Meaning.** Public GitHub repo, open-source licence, README that explains what the agents do and how to run them, no committed secrets. Source: rules item 4; submission item 1.
- **How to satisfy it.** Create the repo during the hackathon. Add a licence. Provide `.env.example` with empty secret fields.
- **How judges can verify.** Open the repo.
- **Disqualification risk.** Private repo, missing licence, committed tokens.

### R7. Demo video of 3 minutes or less

- **Meaning.** The video shows Tirion, the agents running, and the pull-the-plug test. Source: rules item 7; submission item 4.
- **How to satisfy it.** Script the video around those three proofs, plus the morning report if competing for that bonus.
- **How judges can verify.** Watch the video. Demo is 10 of 100 points.
- **Disqualification risk.** Missing video, video over 3 minutes, or a staged demo. Rules item 9 names staged demos.

### R8. Feedback form

- **Meaning.** Submit a short form on what worked, what broke, and what is missing in Tirion and Omega. Source: submission item 5; rules item 7.
- **How to satisfy it.** Fill the form at submission.
- **How judges can verify.** Qualification checklist includes the feedback form.
- **Disqualification risk.** Omitting a required submission item can keep the project from being judged. The rules list the form under submission requirements.

### R9. Work created during the hackathon; no employer material

- **Meaning.** Code, agents, and the SonarQube project are created during the hackathon. No employer code, data, or secrets. A personal repo, a fork of an open-source project, or a sample project is allowed. Source: rules items 2 and 8; FAQ.
- **How to satisfy it.** Start the public repo after 17 December 2026 00:01 IST. Use a sample application the team owns.
- **Disqualification risk.** Recycled projects are named in rules item 9.

### R10. Honest evidence

- **Meaning.** Faked logs, staged demos, or recycled projects mean disqualification. Source: rules item 9.
- **How to satisfy it.** Keep raw logs. Label mock runs as mock. Do not invent SonarQube results.
- **How judges can verify.** Compare the video, the log, GitHub history, and the SonarQube project.

## Judging, after qualification

Verified scorecard, 100 points:

| Criterion | Points | Judge |
| --- | ---: | --- |
| Tirion and SonarQube | 25 | Sonar |
| Omega | 25 | Future AGI |
| How the two tools work together | 20 | Sonar and Future AGI |
| Would a real team leave this running? | 20 | WeMakeDevs |
| Demo video | 10 | WeMakeDevs |

Tie-break: higher “work together” score.

Official integration ladder:

1. **Good.** Built with Tirion and runs on Omega.
2. **Better.** Omega agents read SonarQube results and act on them.
3. **Best.** Omega agents hand every code change to Tirion, and nothing gets merged until SonarQube passes it.

Prize categories:

- Best use of both tools: $1,500. Highest total.
- Best use of Tirion: $1,000. Chosen by Sonar from Tirion scores.
- Best use of Omega: $1,000. Chosen by Future AGI from Omega scores.
- Best morning report: AirPods 5 for each team member. Separate judging. Honesty about failures is encouraged.
- Best social media post: Keychron keyboard. Requires posts on X and LinkedIn before the deadline, tagging the named accounts.
- HomeView draw: star Omega on GitHub before submissions close.

A team can win one cash prize and may also win a bonus.

## Submission checklist

| Item | Required for judging |
| --- | --- |
| Public GitHub repo started during the hackathon | Yes |
| README | Yes |
| Open-source licence | Yes, rules item 4 |
| SonarQube Cloud project link, gate passing on `main` | Yes |
| Six-hour run log | Yes |
| Demo video, 3 minutes or less | Yes |
| Feedback form | Yes |
| X and LinkedIn links | Only for the social prize |
| Star Omega | Only for the HomeView draw |

## Conditions that are easy to miss

- The six-hour run and the pull-the-plug test are both required. One does not replace the other.
- SonarQube is required for the project’s own `main` branch even if the product’s chore is not Sonar remediation.
- The project must work on a real repo the team is allowed to use. It does not need to be production code.
- Model usage is paid by the team, or a local model can be used. Tirion, Omega, and SonarQube Cloud for public projects are free for this event.
- Other AI coding tools are allowed only if Tirion is the main tool and the README lists the others.
- Winners are announced in early January 2027. That does not extend the 23 December deadline.

## Questions for organisers

1. Which quality gate is “the event’s SonarQube quality gate”: Sonar way, Sonar way for agentic AI, or another gate?
2. Does a six-hour run qualify if the connected repository has no new eligible work, provided the log shows real polling and no fabricated fixes?
3. Must the six-hour log be committed to the public repo, or can it be uploaded separately? The overview says to save the log in a `runs/` folder.
4. Is a mock or fixture mode acceptable in the qualification run if it is labelled, or must the six-hour run touch a real GitHub repository?
5. How will judges treat code written with another assistant before Tirion was installed, if the README discloses it?
6. Are there video hosting constraints beyond length and content?
7. The organiser blog says to run at least two agents on Omega. The numbered rules do not state a minimum agent count. Is two a qualification requirement?
8. The same blog says the event is for working professionals who graduated in 2026 or earlier. The official FAQ says anyone can join. Which statement controls eligibility?
9. If automatic analysis cannot import coverage, and the assigned gate includes a new-code coverage condition, is CI-based analysis with a coverage report the expected way to pass? The rules forbid changing or weakening the gate. They do not forbid changing the analysis method.

Until those answers exist, the safe reading is: real unattended execution, real logs, Tirion as the main builder, Omega as the runtime, passing gate on a non-trivial `main`, and no mocked result presented as real work.
