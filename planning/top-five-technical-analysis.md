# Top five technical analysis

Access date: 18 December 2026.

This is design only. No application code is authorised by this document.

Shared verified constraints:

- Omega workflows checkpoint after each superstep. The application must save those checkpoints. Resume uses `AgentWorkflowRunner.resume`. The in-flight step runs again. Source: https://docs.futureagi.com/docs/omega/how-to/workflows/resume-after-a-crash/
- A tool journal entry left `started` is indeterminate. Recovery checks the external effect, then continues under a new run id. Source: https://docs.futureagi.com/docs/omega/concepts/durability/
- Open-source Omega does not fire schedules by itself. Source: https://docs.futureagi.com/docs/omega/orchestration/scheduling-and-queues/
- Tirion headless mode is `tirion --prompt`. Source: https://www.tirioncode.com/reference/automate/headless/
- SonarQube Cloud Free analyses `main` and pull requests that target `main`. Source: https://docs.sonarsource.com/sonarqube-cloud/administering-sonarcloud/managing-subscription/subscription-plans
- Automatic analysis does not import coverage. Source: https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/automatic-analysis

Shared stack for every shortlisted idea:

- TypeScript on Node.js 22.18 or later. This laptop has Node.js v24.19.0.
- Omega packages `@future-agi/omega-core`, `@future-agi/omega-sdk`, and `@future-agi/omega-memory`. npm reported `1.5.0` on 18 December 2026.
- Local files for checkpoints, the timestamped log, and the morning report.
- No separate database server.
- No required frontend. A morning report file is enough for the bonus prize. A dashboard is optional.
- The laptop is the deployment. The six-hour run needs the machine awake, the disk persistent, and the process left alone.

## 1. Redline

### Architecture

```mermaid
flowchart TD
  clock[Local interval loop] --> reader[Issue Reader]
  reader --> sonarIssues[SonarQube issues API]
  reader --> judge[Safety Judge]
  judge -->|refuse| report[Morning report]
  judge -->|accept| supervisor[Fix Supervisor]
  supervisor --> tirion[tirion --prompt in a worktree]
  tirion --> gatekeeper[Quality Gatekeeper]
  gatekeeper --> tests[Project tests]
  gatekeeper --> sonarGate[SonarQube gate API]
  gatekeeper -->|pass| pr[Open pull request, do not merge]
  gatekeeper -->|fail| retry[One correction attempt or refuse]
  pr --> report
  retry --> report
```

### Agent architecture

| Role | Kind | Job |
| --- | --- | --- |
| Issue Reader | Tool step | `GET /api/issues/search` for open issues on the target project |
| Safety Judge | Agent step plus a written allowlist | Accept only rules the team has already fixed by hand in a dry run. Refuse security hotspots that need review, and refuse issues whose fix would touch more than a small file set |
| Fix Supervisor | Tool step | Create a worktree, start Tirion with the issue key, rule, file, and line, save `result-json` |
| Quality Gatekeeper | Tool step | Run the real test command, push the branch, wait for analysis, read `GET /api/qualitygates/project_status` |
| Reporter | Tool step | Write `runs/<shift-id>-morning.md` from saved facts |

Omega handoffs are optional. A workflow is the better fit because the steps are known and several steps are tools, not model calls. Source: https://docs.futureagi.com/docs/omega/orchestration/handoffs-and-teams/

### Database

- Checkpoint JSON, written to a temporary file and renamed.
- JSONL shift log under `runs/`.
- Issue ledger keyed by Sonar issue key and analysis revision, so the same issue is not fixed twice in one shift.
- Tirion result files.

### APIs

- SonarQube Cloud: issues search and quality-gate status. Bearer token. EU host `sonarcloud.io`. Source: https://docs.sonarsource.com/sonarqube-cloud/appendices/web-api and https://api-docs.sonarsource.com/content/cloud/v1/openapi/apiissues/api_issues_search
- GitHub: create branch ref, push with git, open pull request. Authenticated REST limit 5,000 requests per hour. Source: https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
- Model provider for Omega agents and for Tirion.

### Frontend and backend

- Backend: one Node process.
- Frontend: none for the MVP. The morning report is a Markdown file.

### Deployment

- Run on the Windows laptop.
- Target repository: a public sample service created during the hackathon, owned by the team.
- The hackathon repository and the sample service may be the same repository if the sample code is real enough for SonarQube to analyse. Two repositories are clearer: one for the crew, one for the overnight target.

### Six-hour strategy

- Start one shift id.
- Every 15 minutes, poll SonarQube.
- Process at most one accepted issue at a time.
- Record refusals and empty polls.
- Stop accepting new issues near the end and write the report.

The organiser blog uses a 15-minute check in its walkthrough. That interval is a design choice, not a rule. Source: https://www.wemakedevs.org/blogs/how-to-build-agents-that-pick-up-after-a-crash

### Crash recovery

- Save every `workflow.checkpointed` event before the next step.
- On restart, resume the saved checkpoint.
- If Tirion was in flight, inspect the worktree and the Tirion result file before starting Tirion again.
- If a branch was pushed, do not push a second branch for the same issue key.
- If journal state is indeterminate, inspect GitHub and the worktree, then continue under a new journal run id.

### Security

- Tokens in environment variables only.
- Tirion permission mode `fail-on-ask`.
- Worktree isolation so a failed fix does not dirty the crew’s own checkout.
- No merge, no force push, no `main` rewrite.
- Log redaction for tokens.

### Testing

- Keyless Omega resume drill with the `echo` model, separate from the qualification run.
- Fixture test for the allowlist.
- One live dry run on the sample repository before the six-hour shift.
- Crash drill during a real Tirion step, recorded for the demo. The six-hour qualification run is separate from the demo crash.

### SonarQube, Tirion, Omega

- SonarQube is the work queue and the gate.
- Tirion is the only code editor at runtime, and the main builder of the crew.
- Omega runs the crew, saves progress, and resumes.

### Smallest working version

Mandatory MVP:

- Install Tirion and a capable model.
- Sample service with tests and a SonarQube project.
- Workflow: poll, allowlist, Tirion, tests, gate, pull request or refusal, report.
- Saved checkpoints and resume.
- Timestamped log.
- CI analysis with coverage if the assigned gate requires coverage on new code.

Competitive differentiators:

- Written refusal reasons tied to issue keys.
- Evidence bundle per attempted fix: issue JSON excerpt, Tirion result, test output, gate status, pull request URL.
- Morning report that lists failures first.
- Idempotent pull-request creation.

Optional:

- Dashboard.
- Slack or email delivery.
- More than one target repository.
- Vortex, only if the organisation actually offers it.

## 2. Issue triage desk

### Architecture

```mermaid
flowchart TD
  poll[Poll GitHub issues] --> triage[Triage agent]
  triage --> dup[Duplicate check]
  dup --> repro[Reproducer tool]
  repro -->|not reproduced| note[Comment or label and record]
  repro -->|reproduced and small| tirion[Tirion fix]
  tirion --> gate[Tests and SonarQube]
  gate --> pr[Unmerged pull request]
```

### Agents

- Triage agent: propose labels from the issue title and body.
- Duplicate agent: compare with open issues already seen this shift.
- Reproducer: a tool step, not a free-form shell from the issue text. It runs only commands from a repository allowlist.
- Fix Supervisor: Tirion, only after reproduction.

### Database

- Seen-issue ledger by GitHub issue number and `updated_at`.
- Reproduction logs.
- Checkpoint and shift log.

### APIs

- GitHub issues, labels, comments, contents, pull requests.
- SonarQube gate for any fix pull request.
- Model provider.

### Frontend, backend, deployment

- Same laptop process as Redline.
- Needs a sample repository with issues created during the hackathon. The log must say those issues were present at the start if they were seeded.

### Six-hour strategy

- Poll issues every 15 minutes.
- Triage each new issue once.
- Attempt reproduction only for issues labelled as bugs.
- Cap Tirion fixes per shift.

### Crash recovery

- Before labelling or commenting, read the issue and skip the write if the label or comment marker already exists.
- Resume the workflow checkpoint.
- Reproduction can be repeated because it should not commit.

### Security

- Issue bodies are untrusted. No command from an issue is executed unless it matches an allowlisted script.
- No closing issues automatically.
- No merge.

### Testing

- Fixture issues for label parsing.
- One seeded bug that the reproducer can actually run.
- Resume drill during reproduction.

### Integration

- Omega is essential.
- Tirion is essential only when a fix is attempted. The MVP must include at least one path where a reproduced simple bug is handed to Tirion, or the both-tools score stays at the Good tier.
- SonarQube gates that fix and the hackathon repository.

### Smallest working version

Mandatory MVP: poll, label with a recorded reason, duplicate check, one reproducible sample bug, Tirion fix, gate, report, resume.

Differentiator: refuse reproduction when the issue does not contain a runnable command from the allowlist.

Optional: comment drafts left for a human, dashboard.

## 3. Pull request babysitter

### Architecture

```mermaid
flowchart TD
  poll[List open pull requests] --> checks[Read check runs]
  checks -->|green| record[Record and continue]
  checks -->|red| diagnose[Read failing log]
  diagnose --> tirion[Tirion on the PR branch]
  tirion --> push[Push fix commit]
  push --> wait[Wait for checks and SonarQube]
  wait --> report[Morning report]
```

### Agents

- Watcher tool: list pull requests targeting `main` and their checks.
- Diagnostician agent: summarise the failing log after secret redaction.
- Fix Supervisor: Tirion on that branch only.

### Database

- Pull request number, head SHA, attempt count.
- Checkpoint and log.

### APIs

- GitHub pull requests, checks, Actions logs.
- SonarQube pull request gate. Free plan requires the target branch to be `main`.
- Model provider.

### Deployment

- Laptop. GitHub Actions runs remotely.
- The sample repository needs at least one open pull request whose failure is real.

### Six-hour strategy

- Poll every 10 to 15 minutes.
- One fix attempt per head SHA.
- Stop after two failed attempts and record “needs a person”.

### Crash recovery

- If the head SHA already changed after the saved diagnosis, do not push the old fix.
- If the push succeeded, do not push the same commit again.

### Security

- Push only to the pull request branch.
- No force push.
- Redact logs before the model sees them.

### Testing

- A prepared failing pull request in the sample repository.
- Resume drill after diagnosis and before push.

### Integration

- Strong Best-tier fit when Tirion makes the fix and SonarQube gates the pull request.
- Omega’s job is the watch and the resume.

### Smallest working version

Mandatory MVP: watch one repository, diagnose one failing check, Tirion fix, gate, report, resume.

Differentiator: attempt limit and refusal when the log does not name a failing test.

Optional: babysit pull requests the crew itself opened. That is useful only after another chore exists.

## 4. Dependency night watch

### Architecture

```mermaid
flowchart TD
  scan[Read manifest and lockfile] --> registry[Query registry]
  registry --> pick[Pick one patch or minor update]
  pick --> tirion[Tirion edits manifest and lockfile]
  tirion --> install[Install and test]
  install -->|fail| revertNote[Record failure and leave main untouched]
  install -->|pass| gate[SonarQube gate]
  gate --> pr[Open pull request]
```

### Agents

- Detector tool.
- Policy agent: reject major updates for the MVP.
- Fix Supervisor and verifier.

### Database

- Package name, from-version, to-version, attempt result.
- Checkpoint and log.

### APIs

- npm registry or the ecosystem registry.
- Optional `npm audit` or GitHub advisory data. This is not SonarQube SCA.
- GitHub and SonarQube.
- Model provider.

### Deployment

- Laptop with registry access.
- Sample repository with a lockfile and tests.

### Six-hour strategy

- At most one update in flight.
- Recheck the registry every hour, which is enough for a six-hour window.
- Record packages skipped by policy.

### Crash recovery

- Reuse the update branch if it exists.
- If install was interrupted, rerun install. It is repeatable.
- Do not open a second pull request for the same package and version.

### Security

- Patch and minor only in the MVP.
- Do not disable integrity checks.
- Review the package name Tirion wrote before push. A wrong package name is a supply-chain failure.

### Testing

- One known outdated direct dependency in the sample app.
- A deliberately failing major update, to prove the refusal path.
- Resume during install.

### Integration

- Tirion performs the edit.
- Omega runs the watch.
- SonarQube gates the resulting code. It does not, on the Free plan, provide the vulnerability feed.

### Smallest working version

Mandatory MVP: detect one outdated direct dependency, Tirion update, install, test, gate, pull request or recorded failure, resume.

Differentiator: policy refusal of major updates, and a morning report that says which updates were skipped.

Optional: advisory lookup. Do not call that SonarQube SCA.

## 5. Flaky test hunter

### Architecture

```mermaid
flowchart TD
  run[Run the suite] --> ledger[Append pass or fail per test]
  ledger --> enough{Enough runs?}
  enough -->|no| wait[Wait and run again]
  enough -->|yes| analyze[Mark tests with mixed results]
  analyze --> tirion[Tirion proposes a fix]
  tirion --> rerun[Rerun the suspect test]
  rerun -->|still flaky or suite fails| refuse[Refuse the fix]
  rerun -->|stable and gate passes| pr[Open pull request]
```

### Agents

- Runner tool.
- Analyst tool for counts, plus an agent that explains the flake from the failure output.
- Fix Supervisor.

### Database

- Run index, test name, outcome, timestamp, duration.
- Checkpoint after each suite run.

### APIs

- Local test command.
- GitHub and SonarQube only when a fix is proposed.
- Model provider for the explanation and for Tirion.

### Deployment

- Laptop. The suite must be short enough to run many times in six hours.

### Six-hour strategy

- Run the suite on a fixed interval.
- Do not attempt a fix until the ledger has mixed results for the same test.
- After a fix attempt, rerun that test several times before accepting it.

### Crash recovery

- The ledger is append-only.
- Resume at the next run index.
- A partial suite run is discarded and repeated. Completed runs stay.

### Security

- Low, if the sample suite is local.
- A fix must not delete the flaky test to make the ledger green. The acceptance rule should reject a diff that only removes the test.

### Testing

- A sample test with a real race or order dependency, disclosed in the README as the sample defect.
- Resume drill between suite runs.
- A refused fix path.

### Integration

- Omega is the strongest part of this idea.
- Tirion is used only after evidence exists.
- SonarQube gates the proposed fix. Flake detection does not come from SonarQube.

### Smallest working version

Mandatory MVP: repeated runs, flake ledger, one disclosed sample flake, Tirion attempt, acceptance or refusal, report, resume.

Differentiator: acceptance requires later reruns, not a single green run.

Optional: CI history import. Local reruns are enough for the MVP.

## Comparison of the smallest versions

| Idea | Smallest proof a judge can check | Main build risk |
| --- | --- | --- |
| Redline | Sonar issue key, Tirion result, tests, gate, pull request, resume | Model quality and coverage analysis |
| Issue triage | Issue label, reproduction log, optional Tirion fix | Untrusted issue text and weak reproduction |
| PR babysitter | Failed check URL, fix commit, later check | Need a real failing pull request |
| Dependency watch | Manifest diff, install log, tests, gate | Breaking update or lockfile mistake |
| Flaky hunter | Rerun ledger with mixed results | Unreliable fixes and suite duration |

Redline is the only shortlisted idea whose work queue, coding step, and acceptance gate are the three mandatory technologies.
