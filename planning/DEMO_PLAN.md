# Demo plan

The video is 3 minutes or less. It must show Tirion, the agents running, and the pull-the-plug test.

## Before recording

- Tirion is installed and has completed at least one real implementation session in this repository. Keep a short screen recording of that session; the final video can use a few seconds of it.
- SonarQube Cloud shows a computed passing gate on `main`.
- The recovery drill has been run once and the log is on disk.
- The dashboard is running against that real local state.
- Tokens are absent from the screen, the terminal scrollback, and the browser.
- Mock mode, if shown at all, is visibly labelled. The qualification demo should use a real Omega run. A fixture repository is acceptable if the brief’s “real repo you are allowed to use” condition is met. Label fixture and mock paths honestly.

## Three-minute cut

| Time | Shot | Proof |
| --- | --- | --- |
| 0:00–0:20 | Morning report on screen. One sentence: NightWatch triages issues, fixes a narrow class of bugs with Tirion, and opens pull requests only after tests and SonarQube pass. | The deliverable is a report and a pull request, not a chat. |
| 0:20–0:45 | Tirion editing this repository, then the SonarQube Cloud gate on `main` showing Passed. | Tirion and SonarQube were used on the project itself. |
| 0:45–1:20 | Dashboard: shift running, five agents, one issue moving from triage to investigation. Show the investigation evidence and the checkpoint line in the log. | Omega is executing the team. |
| 1:20–2:15 | Pull the plug. Kill the process while a step is running. Show the log line with completed steps and the next step. Start the process again. Show that the completed step does not run again and the next step does. | Qualification requirement. Judges may repeat this. |
| 2:15–2:40 | Quality Guardian result: test command, exit code, SonarQube status. Pull request open, merge button unused. | Success is verified, and nothing is merged. |
| 2:40–3:00 | Six-hour log timestamps, including at least one idle heartbeat and any real failure. Morning report lists completed work separately from failed and human-review work. | Unattended run and honest reporting. |

If the six-hour run is not finished when the video is first cut, record the rest and replace the last segment. Do not film a placeholder log.

## Live drill script

1. `nightwatch shift start --pause-after investigate`
2. Wait for the checkpoint log line.
3. Kill the NightWatch process from another terminal.
4. Show that the process is gone.
5. `nightwatch recover`
6. Show the recovered log line and the Control Room moving to the next agent.
7. Let the issue finish or stop after the next checkpoint if time is short. The video must show continuation, not a second full run from discovery.

## Narration rules

- Say “mock” if the run is mock.
- Say “attempted” if tests failed.
- Read the actual gate status from the screen.
- Do not claim a pull request was merged.
- Do not claim six hours unless the timestamps span six hours.

## Submission checklist

- Public GitHub repository created during the hackathon.
- Open-source licence.
- README with setup, configuration, and how to run a shift.
- `.env.example` with empty secret fields.
- SonarQube Cloud project link, gate passing on `main`.
- `runs/` log covering at least six unattended hours.
- Demo video, 3 minutes or less.
- Feedback form on Tirion and Omega.
- Architecture diagram.
- Recovery drill notes.
- No secrets in git history.

## Morning report prize

The report is written for a maintainer at 07:00. It is short, specific, and honest.

It includes:

- issues examined, categorised, and excluded;
- bugs investigated, with links to evidence;
- fixes attempted and fixes validated;
- test commands and exit codes;
- SonarQube gate status and analysis time;
- pull requests awaiting review;
- failed tasks;
- interrupted and recovered tasks, with timestamps;
- items that need a human.

A failure stays in the report. The bonus judges look for a report that admits what went wrong.
