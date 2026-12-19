# Project ideas

Access date for sources cited here: 18 December 2026.

No idea was assumed in advance. The official page asks for a boring developer chore done overnight, built with Tirion and run on Omega. Sources: https://www.wemakedevs.org/hackathons/nightshift and https://www.wemakedevs.org/hackathons/nightshift/rules

Completion likelihood is qualitative: high, medium, or low. These are not winning probabilities.

Official idea list on the hackathon page: tech debt night crew, dependency night watch, flaky test hunter, issue triage desk, overnight incident watcher, docs drift fixer, pull request babysitter, alert triage desk, config drift checker.

## Competition gaps

Verified existing products:

- SonarQube Remediation Agent fixes eligible Sonar issues and can open a pull request. It needs a separate subscription on top of an annual Team or Enterprise plan. Sources: https://docs.sonarsource.com/sonarqube-cloud/administering-sonarcloud/managing-subscription/subscription-plans and https://docs.sonarsource.com/sonarqube-cloud/administering-sonarcloud/ai-features/administer-remediation-agent
- Dependabot opens dependency update pull requests. Source: https://docs.github.com/en/code-security/dependabot/dependabot-version-updates/about-dependabot-version-updates
- Renovate opens dependency update pull requests and can schedule them. Source: https://docs.renovatebot.com/
- GitHub Copilot can triage issues, prepare release notes, watch a pull request, and fix failed checks, on plans and policies that enable those features. A GitHub Actions-based Copilot session has a 59-minute limit. Source: https://docs.github.com/en/copilot/concepts/agents/coding-agent/about-coding-agent

What remains open for this hackathon:

- A Free-plan team cannot assume Remediation Agent or Vortex.
- Existing bots often open a change and stop. Night Shift scores whether the work can be trusted after a crash and a six-hour unattended run.
- A distinctive entry shows the refusal, the evidence, the gate result, and the resume. It does not claim to replace those products.

## Idea 1. Redline

1. **Name.** Redline.
2. **One line.** An overnight Omega crew that reads SonarQube issues, refuses unsafe ones, and hands each accepted code change to Tirion.
3. **Problem.** SonarQube backlogs sit open because fixing them unattended is hard to trust.
4. **Users.** Maintainers of a small repository who already run SonarQube Cloud.
5. **Why it matters.** The hackathon’s Best integration tier is exactly this loop: code changes go to Tirion, and a change is not treated as deliverable until SonarQube passes it.
6. **How it works.** Poll SonarQube, classify each open issue, refuse anything outside a safe allowlist, send the rest to Tirion in an isolated worktree, run tests, read the pull-request gate, open a pull request only after those checks pass, and write a morning report.
7. **What agents do.** Fetch issues, decide safe or refuse, prepare a Tirion task, verify tests and gate status, open or skip the pull request, write the report.
8. **Agents.** Four Omega roles: Issue Reader, Safety Judge, Fix Supervisor, Quality Gatekeeper. A fifth report writer can be a tool step.
9. **Roles.** Issue Reader calls the SonarQube API. Safety Judge applies the allowlist and records refusals. Fix Supervisor starts Tirion and never edits files itself. Quality Gatekeeper runs tests and reads gate status.
10. **Collaboration.** A workflow passes the issue record from reader to judge to supervisor to gatekeeper. A refusal skips Tirion and goes to the report.
11. **Tirion.** Main builder of this repository, and the only runtime worker allowed to change application code.
12. **Omega.** Owns the workflow, checkpoints, resume, retries, and the overnight loop.
13. **SonarQube.** Supplies the issue list, analyses each pull request, and decides whether the hackathon repository’s `main` passes.
14. **Why all three.** Remove Tirion and the code change has no required coding agent. Remove Omega and the overnight recovery story disappears. Remove SonarQube and the crew has no issue source and no gate.
15. **Six hours.** Repeated real polls. Each poll records issue keys, refusals, Tirion exit status, test output, and gate status. Empty polls still write a timestamp and the query result.
16. **Interruption.** The process dies. The last saved checkpoint remains. A Tirion child may still be running or may have died with the parent.
17. **Resume.** Restart loads the checkpoint. Finished steps do not run again. An in-flight step runs again. Before repeating a push or pull-request create, the crew checks whether that branch or pull request already exists.
18. **Output.** A morning report, refused-issue list, Tirion result files, test logs, SonarQube links, and unmerged pull requests.
19. **Difference.** Remediation Agent is a paid Sonar product. Redline is an Omega crew with crash recovery, explicit refusals, and a Free-plan SonarQube API. It does not claim Sonar’s remediation quality.
20. **Complexity.** Medium.
21. **Development time.** About three focused days after Tirion and a model are available, plus the six-hour run.
22. **APIs.** SonarQube Cloud Web API, GitHub REST API, and a model provider for Omega and Tirion.
23. **Infrastructure.** This Windows laptop, Git, Node.js, local worktrees, and the public sample repository.
24. **Cost.** Tirion, Omega, and public SonarQube Cloud are free for the event. Model usage is the team’s cost. Source: hackathon FAQ.
25. **Security.** Tokens stay in the environment. Tirion runs with `fail-on-ask`. The crew never merges. Logs redact tokens.
26. **Blockers.** Tirion is not installed. No model API key is set. The installed Ollama model is `qwen2.5-coder:1.5b`, which may be too weak for reliable fixes. Automatic analysis does not import coverage.
27. **Judge verification.** Open the Sonar issue, the Tirion result, the test log, the pull request, the gate, and the checkpoint resume in the log.
28. **Three-minute demo.** Show Tirion writing the crew, start a fix, kill the process, resume at the saved step, show the gate, and read the honest report.
29. **Compliance.** Fits the official tech-debt idea and the submission rules, if the six-hour log and gate are real.
30. **Completion likelihood.** Medium. The loop is finishable. Reliable Tirion fixes depend on a stronger model than the one currently installed.

## Idea 2. Issue triage desk

1. **Name.** Night Desk.
2. **One line.** Omega agents label new GitHub issues, flag duplicates, try to reproduce bugs, and ask Tirion to draft fixes for simple ones.
3. **Problem.** New issues pile up overnight and waste the morning.
4. **Users.** Maintainers of an active GitHub repository.
5. **Why it matters.** The official sample log starts with issue triage.
6. **How it works.** Poll issues, classify them, comment or label, attempt reproduction, and open a fix pull request only when reproduction evidence exists.
7. **What agents do.** Read issues, compare them with existing issues, run a reproduction command, and supervise Tirion when the bug is reproduced and the fix is small.
8. **Agents.** Three or four: Triage, Duplicate Checker, Reproducer, Fix Supervisor.
9. **Roles.** Triage labels. Duplicate Checker compares titles and bodies. Reproducer runs the project. Fix Supervisor calls Tirion.
10. **Collaboration.** Handoff or workflow: triage result decides whether reproduction runs.
11. **Tirion.** Builder, and the worker for simple reproduced bugs.
12. **Omega.** Polling, handoffs, checkpoints, and resume.
13. **SonarQube.** Required on this repository’s `main`. On a fix pull request, the gate decides whether the change can be proposed. Issue labelling itself does not need SonarQube.
14. **Why all three.** The full official idea includes Tirion fixes. SonarQube is the merge gate for those fixes. Omega keeps the desk running.
15. **Six hours.** Poll new issues, triage each one once, and record issues that could not be reproduced.
16. **Interruption.** A label or comment may have been posted before the crash.
17. **Resume.** Check GitHub for the label or comment before posting again. Continue at the saved step.
18. **Output.** Labelled issues, duplicate notes, reproduction logs, and any unmerged fix pull requests.
19. **Difference.** Copilot automations can triage issues where that feature is enabled. A Night Shift entry still has to show Omega recovery and Tirion.
20. **Complexity.** High, if reproduction is real.
21. **Development time.** Four days is tight for reliable reproduction.
22. **APIs.** GitHub issues, contents, and pull requests. A model provider. SonarQube for gates.
23. **Infrastructure.** Laptop plus a sample repository with seeded issues created during the hackathon.
24. **Cost.** Model calls and GitHub API usage. Authenticated REST limit is 5,000 requests per hour. Source: https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
25. **Security.** Issue text is untrusted input. The reproducer must not run arbitrary commands from an issue body.
26. **Blockers.** Reproducing arbitrary bugs overnight is unreliable. A sample repository with prepared issues can look staged if the log pretends the issues arrived on their own.
27. **Judge verification.** Compare labels and comments on GitHub with the log.
28. **Demo.** New issue, triage, crash during reproduction, resume, morning list.
29. **Compliance.** Official idea. Qualification is possible if a fix actually goes through Tirion and SonarQube when code changes.
30. **Completion likelihood.** Medium to low for a trustworthy reproducer. Higher if the scope stops at labelling, but labelling alone makes Tirion a weak runtime tool.

## Idea 3. Dependency night watch

1. **Name.** Package Watch.
2. **One line.** An Omega agent finds outdated packages, Tirion updates them, and a pull request opens only when tests and SonarQube pass.
3. **Problem.** Dependency updates are repetitive and easy to postpone.
4. **Users.** Maintainers of a Node.js or Python service.
5. **Why it matters.** Official idea. Outdated packages are a real chore.
6. **How it works.** Read the manifest and lockfile, query the registry, pick one update, hand the edit to Tirion, install, test, analyse, and open a pull request.
7. **What agents do.** Detect updates, reject major upgrades that fail tests, supervise Tirion, and record the result.
8. **Agents.** Three: Detector, Updater Supervisor, Verifier.
9. **Roles.** Detector lists candidates. Supervisor calls Tirion. Verifier runs install, tests, and the gate.
10. **Collaboration.** One update at a time through a workflow, so a crash does not start three upgrades.
11. **Tirion.** Edits the manifest and lockfile and can fix compile breaks.
12. **Omega.** Schedules the watch, checkpoints each update, and resumes.
13. **SonarQube.** Gates the pull request. Free-plan SonarQube Cloud does not include Software Composition Analysis. Source: subscription plans page.
14. **Why all three.** Tirion performs the code and lockfile change. Omega keeps the night loop. SonarQube checks the resulting code. Vulnerability discovery itself would need another source, such as `npm audit` or GitHub advisories.
15. **Six hours.** Check the registry on an interval, attempt a bounded number of updates, and record packages that failed tests.
16. **Interruption.** An install or test may be halfway done. A branch may already have been pushed.
17. **Resume.** Reuse the existing branch if the push succeeded. Do not open a second pull request for the same update.
18. **Output.** Update pull requests, failed-update notes, and test logs.
19. **Difference.** Dependabot and Renovate already open update pull requests. The hackathon difference is the Omega recovery loop and the SonarQube gate, not the existence of update pull requests.
20. **Complexity.** Medium to high, because upgrades break tests.
21. **Development time.** Three to four days.
22. **APIs.** npm registry or equivalent, GitHub, SonarQube, model provider.
23. **Infrastructure.** Laptop with network access to the registry.
24. **Cost.** Model usage. Registry access is normally free for public packages.
25. **Security.** A malicious package version is a supply-chain risk. The crew should prefer patch and minor updates and never disable lockfile checks.
26. **Blockers.** Breaking upgrades, lockfile churn, and the missing Free-plan SCA feature.
27. **Judge verification.** Pull request diff, test log, and gate status.
28. **Demo.** Detect one outdated package, kill during tests, resume, show the pull request or the recorded failure.
29. **Compliance.** Official idea, if Tirion makes the change and SonarQube gates it.
30. **Completion likelihood.** Medium. One successful patch update is realistic. A general dependency bot is not.

## Idea 4. Flaky test hunter

1. **Name.** Flake Hunt.
2. **One line.** Omega reruns tests overnight, identifies tests that fail intermittently, and asks Tirion to fix the ones with evidence.
3. **Problem.** Flaky tests waste CI time and hide real failures.
4. **Users.** Teams with an automated test suite.
5. **Why it matters.** Official idea. Overnight reruns are a natural six-hour workload.
6. **How it works.** Run the suite many times, record pass and fail counts, isolate a flaky test, ask Tirion for a fix, and keep the fix only if later reruns stay green and SonarQube passes.
7. **What agents do.** Schedule reruns, compute flake evidence, supervise the fix, and reject a fix that does not reduce the flake.
8. **Agents.** Three: Runner, Analyst, Fix Supervisor.
9. **Roles.** Runner executes tests. Analyst compares results. Supervisor calls Tirion.
10. **Collaboration.** Analyst receives the run ledger. Supervisor acts only when the flake count crosses a written threshold.
11. **Tirion.** Changes the test or the product code.
12. **Omega.** Keeps the rerun loop alive and resumes the ledger.
13. **SonarQube.** Gates the fix. Flake detection itself is a test result, not a Sonar finding.
14. **Why all three.** The night loop needs Omega. The code change needs Tirion. The proposed change still needs the SonarQube gate to reach the Best tier.
15. **Six hours.** Repeated suite runs produce real counts. This is honest work even when no fix is accepted.
16. **Interruption.** A test process may be running. Partial results must be stored after each suite run.
17. **Resume.** Reload the ledger and continue with the next run index. Do not discard completed runs.
18. **Output.** A flake table, rerun logs, and any accepted fix pull request.
19. **Difference.** CI systems can rerun jobs. Few unattended crews both measure flakes and refuse a Tirion fix that fails the next reruns.
20. **Complexity.** High, because a wrong “fix” can hide a flake.
21. **Development time.** Four days.
22. **APIs.** GitHub if pull requests are opened. SonarQube. Model provider. Tests run locally.
23. **Infrastructure.** Laptop CPU for repeated suites. A slow suite may not finish enough runs in six hours.
24. **Cost.** Local compute. Model usage only when a fix is attempted.
25. **Security.** Low if the suite is the team’s own sample app.
26. **Blockers.** Need a real flake. Planting a flake and then “discovering” it must be disclosed. Fixing flakes correctly is hard.
27. **Judge verification.** Raw rerun logs with timestamps and outcomes.
28. **Demo.** Show the flake counts, kill mid-rerun, resume the ledger, show a refused or accepted fix.
29. **Compliance.** Official idea. The six-hour log can be genuine.
30. **Completion likelihood.** Low to medium. Detection is feasible. A reliable fix is not.

## Idea 5. Docs drift fixer

1. **Name.** Drift Note.
2. **One line.** Omega compares documented commands with the code, and Tirion updates the docs that no longer match.
3. **Problem.** READMEs drift from `package.json` scripts and public APIs.
4. **Users.** Maintainers of a small repository.
5. **Why it matters.** Official idea. The organiser’s crash walkthrough uses a README script mismatch.
6. **How it works.** Extract script names from the README and the manifest, record mismatches, ask Tirion to update the README, and check the comparison again.
7. **What agents do.** One agent explains the mismatch. A second reviews the explanation. Tirion edits the docs.
8. **Agents.** Two, matching the organiser walkthrough, plus a Tirion worker.
9. **Roles.** Inspector writes the finding. Reviewer checks it against the original lists. Fix Supervisor calls Tirion.
10. **Collaboration.** Reviewer receives the inspector’s note and the original evidence.
11. **Tirion.** Edits documentation.
12. **Omega.** Saves the inspector step and resumes at review.
13. **SonarQube.** Still required on `main`. Markdown analysis is limited compared with application code. The runtime gate is less central than in a code-fix crew.
14. **Why all three.** The rules require all three. The product itself leans on Omega and Tirion. SonarQube’s strongest role is the repository gate and any code the docs change touches.
15. **Six hours.** Recheck the repository on an interval and record each comparison.
16. **Interruption.** The inspector may have finished and the reviewer may not.
17. **Resume.** The walkthrough shows resume at the review step.
18. **Output.** A mismatch report and a docs pull request.
19. **Difference.** The organiser published a README checker walkthrough. Copying that walkthrough is a weak original entry.
20. **Complexity.** Low to medium.
21. **Development time.** Two days for a narrow checker.
22. **APIs.** GitHub if a pull request is opened. Model provider.
23. **Infrastructure.** Laptop.
24. **Cost.** Low if a local model is enough for short explanations.
25. **Security.** Low.
26. **Blockers.** Low judging ceiling. Many teams can follow the published walkthrough.
27. **Judge verification.** The two file lists and the report.
28. **Demo.** Mismatch, crash after inspect, resume at review, Tirion doc edit.
29. **Compliance.** Can qualify. Scoring on Tirion-and-SonarQube and on both-tools is harder.
30. **Completion likelihood.** High for the checker. Lower as a winning entry.

## Idea 6. Pull request babysitter

1. **Name.** PR Watch.
2. **One line.** Omega watches open pull requests, and when a check fails Tirion fixes the problem and pushes again.
3. **Problem.** Failed checks sit overnight.
4. **Users.** Maintainers with open pull requests.
5. **Why it matters.** Official idea. Copilot Agent Merge already watches some pull-request blockers where that feature is available.
6. **How it works.** List open pull requests, read check status, classify the failure, send the failing diff to Tirion, push a fix commit, and wait for the new checks and the SonarQube gate.
7. **What agents do.** Watch, diagnose, supervise Tirion, and stop after a retry limit.
8. **Agents.** Three: Watcher, Diagnostician, Fix Supervisor.
9. **Roles.** Watcher lists pull requests and checks. Diagnostician reads the failing log. Supervisor calls Tirion.
10. **Collaboration.** A failed check creates a job. A passing check closes the job.
11. **Tirion.** Writes the fix commit.
12. **Omega.** Polls, checkpoints each diagnosis, and resumes.
13. **SonarQube.** Free plan analyses pull requests whose target is `main`. The gate is the acceptance check.
14. **Why all three.** The code change is Tirion’s. The overnight watch is Omega’s. The gate is SonarQube’s.
15. **Six hours.** Poll checks. If no pull request fails, the log records the empty watch. A useful demo needs a real failing pull request.
16. **Interruption.** A fix commit may already have been pushed.
17. **Resume.** Read the branch head before pushing again.
18. **Output.** Updated pull requests, or a note that the failure needs a person.
19. **Difference.** Must beat a generic “AI fixes CI” demo with recovery and a refusal when the failure is not understood.
20. **Complexity.** Medium to high.
21. **Development time.** Three to four days.
22. **APIs.** GitHub checks, Actions logs, pull requests, SonarQube, model provider.
23. **Infrastructure.** Laptop. GitHub Actions runs in GitHub’s cloud.
24. **Cost.** Model usage. Actions minutes on a public repository are generally available, but the exact allowance was not re-verified in this research.
25. **Security.** The crew must not force-push `main`. It should push only to the pull request branch.
26. **Blockers.** Needs failing pull requests. Creating failures only for the demo must not be presented as overnight production traffic.
27. **Judge verification.** Check run URLs, the fix commit, and the later check status.
28. **Demo.** Failing check, Tirion fix, crash, resume, new check result.
29. **Compliance.** Official idea.
30. **Completion likelihood.** Medium.

## Idea 7. CI failure investigator

1. **Name.** Red Build.
2. **One line.** Omega reads failed workflow runs, writes a diagnosis, and asks Tirion to fix only failures it can reproduce locally.
3. **Problem.** A red `main` build waits until morning.
4. **Users.** Maintainers who rely on GitHub Actions.
5. **Why it matters.** Close to the official incident and pull-request ideas, focused on CI logs.
6. **How it works.** Poll failed runs, download the log, reproduce the command locally, and fix only when the local failure matches.
7. **Agents.** Three: Log Reader, Reproducer, Fix Supervisor.
8. **Number.** Three.
9. **Roles.** Log Reader extracts the failing command. Reproducer runs it. Supervisor calls Tirion.
10. **Collaboration.** No fix starts without a matching local failure.
11. **Tirion.** Applies the fix.
12. **Omega.** Polls and checkpoints the investigation.
13. **SonarQube.** Gates the fix pull request.
14. **Why all three.** Same Best-tier loop as the babysitter, with reproduction as the trust step.
15. **Six hours.** Poll Actions. Record green runs and failed runs.
16. **Interruption.** Reproduction may be in progress.
17. **Resume.** Rerun the reproduction. It is read-only if it does not commit.
18. **Output.** Diagnosis notes and fix pull requests.
19. **Difference.** Distinct from the babysitter because it starts from `main` workflow failures, not open pull requests.
20. **Complexity.** High.
21. **Development time.** Four days.
22. **APIs.** GitHub Actions logs, GitHub contents, SonarQube.
23. **Infrastructure.** Laptop must be able to run the sample project’s CI command.
24. **Cost.** Model usage.
25. **Security.** CI logs can contain secrets. Redact before sending logs to a model.
26. **Blockers.** Log download permissions, flaky CI, and secret leakage.
27. **Judge verification.** Workflow run URL and local reproduction output.
28. **Demo.** Failed run, local reproduce, crash, resume, fix or refusal.
29. **Compliance.** Possible, though it is not one of the nine named ideas.
30. **Completion likelihood.** Medium to low.

## Idea 8. Secret exposure night watch

1. **Name.** Leak Watch.
2. **One line.** Omega scans the repository for exposed secrets and opens a report. Tirion removes the secret from current files. History rewriting stays a human decision.
3. **Problem.** Secrets committed to a repository stay exposed until someone notices.
4. **Users.** Maintainers of a public sample repository.
5. **Why it matters.** A real defensive chore. Tirion already masks secrets before model calls.
6. **How it works.** Scan the tree with a local secret scanner, record findings, and propose a current-file removal. Do not print the secret value.
7. **Agents.** Three: Scanner, Triage, Remediator Supervisor.
8. **Number.** Three.
9. **Roles.** Scanner runs the tool. Triage drops obvious false positives by rule. Supervisor asks Tirion to replace the value with an environment reference.
10. **Collaboration.** Only confirmed current-file findings reach Tirion.
11. **Tirion.** Edits the current files.
12. **Omega.** Runs the scan loop and resumes.
13. **SonarQube.** Can raise some secret-related findings depending on rules and plan. The primary detector should be a dedicated scanner. This was not re-verified rule by rule in this research.
14. **Why all three.** Required by the event. SonarQube is weaker here than in the tech-debt crew.
15. **Six hours.** Rescan after each commit and record findings.
16. **Interruption.** A scan is cheap to repeat. A file edit is not.
17. **Resume.** Check whether the secret is already gone before editing again.
18. **Output.** A redacted finding list and a pull request.
19. **Difference.** Secret scanners already exist. The crew’s value is the overnight loop and the refusal to rewrite history.
20. **Complexity.** Medium.
21. **Development time.** Three days.
22. **APIs.** GitHub, optional scanner database, model provider.
23. **Infrastructure.** Laptop.
24. **Cost.** Low if the scanner is local.
25. **Security.** High. A demo secret must be a revoked dummy. Logs must never contain the value. Rotation cannot be automated safely in this hackathon.
26. **Blockers.** Safe demonstration, false positives, and the temptation to show a real credential.
27. **Judge verification.** Redacted report and the pull request diff, with the dummy secret already revoked.
28. **Demo.** Hard to show without putting a secret-shaped string on screen.
29. **Compliance.** Possible. Risk of a staged or unsafe demo is high.
30. **Completion likelihood.** Medium for a reporter. Low for a trustworthy remediator.

## Idea 9. Accessibility night auditor

1. **Name.** Access Night.
2. **One line.** Omega runs accessibility checks on a sample web app, and Tirion fixes only issues with a failing automated check.
3. **Problem.** Accessibility regressions land unnoticed.
4. **Users.** Teams shipping a small web UI.
5. **Why it matters.** Useful, and less crowded than issue triage.
6. **How it works.** Start the app, run an automated checker, store violations, fix one violation with Tirion, and rerun the checker.
7. **Agents.** Three: Auditor, Prioritizer, Fix Supervisor.
8. **Number.** Three.
9. **Roles.** Auditor runs the checker. Prioritizer picks violations with a stable selector. Supervisor calls Tirion.
10. **Collaboration.** A fix is accepted only when the same check passes.
11. **Tirion.** Edits UI code.
12. **Omega.** Overnight loop and resume.
13. **SonarQube.** Gates the code change. It is not the accessibility oracle.
14. **Why all three.** Required. The product’s main signal is the accessibility checker, so SonarQube is a gate rather than the source of work.
15. **Six hours.** Recheck after each accepted or refused fix, and record pages that did not change.
16. **Interruption.** The browser or checker process may die.
17. **Resume.** Rerun the check. Store the previous violation list so the report can compare.
18. **Output.** Violation report and fix pull requests.
19. **Difference.** axe and Lighthouse already audit pages. The crew adds overnight repair with a recheck.
20. **Complexity.** Medium to high.
21. **Development time.** Four days, including a sample UI.
22. **APIs.** Local checker. GitHub. SonarQube. Model provider.
23. **Infrastructure.** Laptop, local browser automation, 16 GB RAM.
24. **Cost.** Low beyond model usage.
25. **Security.** Low for a local sample app.
26. **Blockers.** Browser automation on Windows, and a UI that SonarQube can still analyse cleanly.
27. **Judge verification.** Before and after checker output.
28. **Demo.** Violation, Tirion fix, crash, resume, passing recheck.
29. **Compliance.** Possible. Weaker fit to the stated developer-chore frame.
30. **Completion likelihood.** Medium to low.

## Idea 10. License notice clerk

1. **Name.** Notice Clerk.
2. **One line.** Omega inventories dependency licenses and asks Tirion to update a NOTICE file when the inventory changes.
3. **Problem.** License notices drift when dependencies change.
4. **Users.** Maintainers who must publish third-party notices.
5. **Why it matters.** Real compliance chore. Narrow.
6. **How it works.** Read the lockfile, look up licenses, compare with NOTICE, and update the file.
7. **Agents.** Two: Inventory and Clerk.
8. **Number.** Two.
9. **Roles.** Inventory builds the list. Clerk supervises the NOTICE edit.
10. **Collaboration.** Clerk acts only when the inventory hash changes.
11. **Tirion.** Edits NOTICE or a docs file.
12. **Omega.** Scheduled inventory and resume.
13. **SonarQube.** Repository gate. License policy is not a Free-plan SonarQube strength; SCA is a separate subscription.
14. **Why all three.** Only because the event requires them. The chore does not need SonarQube to discover the work.
15. **Six hours.** Recompute the inventory and record the hash.
16. **Interruption.** Safe to repeat the inventory.
17. **Resume.** Compare the saved hash.
18. **Output.** Inventory report and a NOTICE pull request.
19. **Difference.** License scanners already exist. The overnight clerk is thin.
20. **Complexity.** Low.
21. **Development time.** Two days.
22. **APIs.** Package registry license metadata, GitHub, model provider.
23. **Infrastructure.** Laptop.
24. **Cost.** Low.
25. **Security.** Low. License metadata can be wrong; the report should cite the source field.
26. **Blockers.** Weak Tirion and SonarQube story.
27. **Judge verification.** Lockfile, inventory, and NOTICE diff.
28. **Demo.** Quiet. Little crash drama.
29. **Compliance.** Can qualify. Unlikely to score well on both-tools.
30. **Completion likelihood.** High for a clerk. Low as a winner.

## Idea 11. API contract drift checker

1. **Name.** Contract Night.
2. **One line.** Omega compares an OpenAPI document with the running sample API, and Tirion updates the document or a client when they diverge.
3. **Problem.** API docs drift from handlers.
4. **Users.** Maintainers of a small HTTP API.
5. **Why it matters.** A real integration chore.
6. **How it works.** Start the API, exercise documented routes, record mismatches, and propose a docs or test update.
7. **Agents.** Three: Exerciser, Comparer, Fix Supervisor.
8. **Number.** Three.
9. **Roles.** Exerciser calls routes. Comparer diffs status codes and shapes. Supervisor calls Tirion.
10. **Collaboration.** Tirion runs only after a mismatch is recorded with request and response evidence.
11. **Tirion.** Updates the OpenAPI file or a client stub.
12. **Omega.** Overnight checks and resume.
13. **SonarQube.** Gates code changes.
14. **Why all three.** Workable, but the core detector is the contract test, not SonarQube.
15. **Six hours.** Repeat the contract run and record the result.
16. **Interruption.** The API process may die with the parent.
17. **Resume.** Restart the API and rerun the contract check.
18. **Output.** Mismatch report and a pull request.
19. **Difference.** Contract-test tools already exist. The crew adds unattended repair.
20. **Complexity.** Medium.
21. **Development time.** Three to four days.
22. **APIs.** Local HTTP. GitHub. SonarQube.
23. **Infrastructure.** Laptop.
24. **Cost.** Low.
25. **Security.** The sample API must not use real customer data.
26. **Blockers.** Building both the sample API and the crew.
27. **Judge verification.** Request log and the diff.
28. **Demo.** Mismatch, crash, resume, updated contract.
29. **Compliance.** Possible.
30. **Completion likelihood.** Medium.

## Idea 12. Coverage gap closer

1. **Name.** Cover Night.
2. **One line.** Omega finds uncovered lines from a real coverage report, and Tirion adds tests until the new-code coverage condition can pass.
3. **Problem.** Agent-written code often fails a coverage gate.
4. **Users.** Teams whose quality gate requires coverage on new code.
5. **Why it matters.** Sonar way lists a new-code coverage condition of at least 80 percent. Automatic analysis does not import coverage.
6. **How it works.** Run tests with coverage, read uncovered lines, ask Tirion to add tests, rerun, and stop when the report meets the written threshold.
7. **Agents.** Three: Coverage Reader, Gap Picker, Test Supervisor.
8. **Number.** Three.
9. **Roles.** Reader parses the coverage report. Picker chooses files. Supervisor calls Tirion.
10. **Collaboration.** A new test is kept only if coverage rises and existing tests still pass.
11. **Tirion.** Writes tests.
12. **Omega.** Loop, checkpoints, resume.
13. **SonarQube.** The coverage condition is the reason the chore exists, once CI imports the report.
14. **Why all three.** Strong SonarQube role. Tirion writes the tests. Omega runs the night.
15. **Six hours.** Repeated coverage runs and test additions, with refusals when a generated test does not raise coverage.
16. **Interruption.** A test run may be incomplete.
17. **Resume.** Rerun coverage. Do not count a partial report as success.
18. **Output.** Coverage report, new tests, and the gate status.
19. **Difference.** Coverage tools report gaps. They do not run an overnight Omega crew that refuses weak tests.
20. **Complexity.** Medium to high.
21. **Development time.** Three to four days.
22. **APIs.** Local test runner, SonarQube, GitHub, model provider.
23. **Infrastructure.** Laptop. CI must import coverage if the gate requires it.
24. **Cost.** Model usage for test generation.
25. **Security.** Low for a sample app. Generated tests can be vacuous; the acceptance rule must require a coverage increase and a passing suite.
26. **Blockers.** Vacuous tests, and CI analysis setup.
27. **Judge verification.** Coverage report before and after, and the SonarQube measure.
28. **Demo.** Uncovered lines, Tirion test, crash, resume, coverage change.
29. **Compliance.** Strong Sonar story. Slightly less of a named official chore.
30. **Completion likelihood.** Medium.

## Idea 13. Config drift checker

1. **Name.** Config Watch.
2. **One line.** Omega compares declared Kubernetes or Terraform config with a running environment, and Tirion opens a pull request for the drift.
3. **Problem.** Live config diverges from the repository.
4. **Users.** Platform engineers.
5. **Why it matters.** Official idea, and the page names platform engineers as an audience.
6. **How it works.** Read declared config, read live state, diff, and propose a repository change.
7. **Agents.** Three: Declared Reader, Live Reader, Fix Supervisor.
8. **Number.** Three.
9. **Roles.** Each reader collects one side. Supervisor calls Tirion.
10. **Collaboration.** A pull request is proposed only when both sides were read successfully.
11. **Tirion.** Edits Terraform or manifests.
12. **Omega.** Overnight compare and resume.
13. **SonarQube.** Can analyse Terraform and related files, depending on language support. The gate still applies to this repository.
14. **Why all three.** Possible, but live infrastructure is the hard dependency.
15. **Six hours.** Repeat the compare. A static fake “live” state would be staged unless it is a real local cluster the team controls.
16. **Interruption.** A cluster read may fail.
17. **Resume.** Repeat the read. It is observational.
18. **Output.** Drift report and a pull request.
19. **Difference.** Drift tools exist in the infrastructure ecosystem. This research did not re-verify a specific product page.
20. **Complexity.** High on this laptop.
21. **Development time.** More than the remaining window if a real cluster must be built.
22. **APIs.** Kubernetes or cloud APIs, GitHub, SonarQube.
23. **Infrastructure.** A cluster or cloud account. Docker is installed locally. A real Kubernetes cluster was not verified.
24. **Cost.** Cloud cost if a cluster is created. This research did not create one.
25. **Security.** Cloud credentials are high risk.
26. **Blockers.** No verified cluster, credential risk, and limited days.
27. **Judge verification.** Declared file, live read, and diff.
28. **Demo.** Possible only with a real local environment.
29. **Compliance.** Official idea. Poor fit to the current machine and deadline.
30. **Completion likelihood.** Low.

## Idea 14. Overnight incident watcher

1. **Name.** Incident Note.
2. **One line.** Omega watches sample application logs, writes what went wrong, and asks Tirion to draft a fix for a reproduced error.
3. **Problem.** Overnight errors are found in the morning without a diagnosis.
4. **Users.** Developers on call for a small service.
5. **Why it matters.** Official idea.
6. **How it works.** Tail a log file produced by a sample service, group repeated errors, reproduce one, and draft a fix.
7. **Agents.** Three: Log Watcher, Diagnoser, Fix Supervisor.
8. **Number.** Three.
9. **Roles.** Watcher collects new lines. Diagnoser writes the note from evidence. Supervisor calls Tirion.
10. **Collaboration.** A fix starts only after the error is reproduced.
11. **Tirion.** Drafts the fix.
12. **Omega.** Long watch, checkpoints, resume.
13. **SonarQube.** Gates the fix.
14. **Why all three.** The official idea says Tirion drafts a fix checked by SonarQube.
15. **Six hours.** A sample service must emit real logs during the run. Generating errors only to fill the log must be disclosed.
16. **Interruption.** The log offset must be saved.
17. **Resume.** Continue from the saved offset. Do not re-report the same lines as new.
18. **Output.** Incident notes and optional fix pull requests.
19. **Difference.** Log platforms already alert. The crew’s value is the reproduced diagnosis and the gated fix.
20. **Complexity.** Medium to high.
21. **Development time.** Four days.
22. **APIs.** Local logs, GitHub, SonarQube, model provider.
23. **Infrastructure.** Laptop running a sample service.
24. **Cost.** Low beyond model usage.
25. **Security.** Logs can contain secrets.
26. **Blockers.** Need a service that fails for a real reason the crew can reproduce.
27. **Judge verification.** Log excerpt, reproduction, and note.
28. **Demo.** Error appears, note is written, crash, resume from offset.
29. **Compliance.** Official idea.
30. **Completion likelihood.** Medium to low.

## Idea 15. Alert triage desk

1. **Name.** Alert Desk.
2. **One line.** Omega groups noisy overnight alerts, and Tirion drafts a fix or a runbook update that SonarQube checks.
3. **Problem.** Repeated alerts hide the one that matters.
4. **Users.** On-call developers.
5. **Why it matters.** Official idea.
6. **How it works.** Ingest a local alert file or webhook, group by fingerprint, and propose a runbook or code change.
7. **Agents.** Three: Ingest, Grouper, Drafter Supervisor.
8. **Number.** Three.
9. **Roles.** Ingest stores alerts. Grouper clusters them. Supervisor calls Tirion.
10. **Collaboration.** Tirion sees one group and the evidence, not the raw flood.
11. **Tirion.** Drafts the runbook or code change.
12. **Omega.** Overnight ingest and resume.
13. **SonarQube.** Checks a code change. A runbook-only change is a weaker Sonar story.
14. **Why all three.** Required. Alert grouping alone does not need Tirion.
15. **Six hours.** Needs a real alert source. A script that emits fake alerts is staged unless it is clearly a sample generator under test.
16. **Interruption.** Unacked alerts must remain stored.
17. **Resume.** Reload the alert store and continue grouping.
18. **Output.** Grouped alert report and optional pull request.
19. **Difference.** Alert managers already group noise. The hackathon entry must show more than a summarizer.
20. **Complexity.** Medium.
21. **Development time.** Three days for a local alert file. Longer for a real pager integration.
22. **APIs.** Optional Slack or Discord. GitHub. SonarQube.
23. **Infrastructure.** Laptop.
24. **Cost.** Low for a local file.
25. **Security.** Webhook secrets and alert payloads.
26. **Blockers.** No real alert source was verified on this machine.
27. **Judge verification.** Raw alerts and the grouped report.
28. **Demo.** Grouping is less visual than a crash during a code fix.
29. **Compliance.** Official idea. Easy to become a text-only summarizer, which this research was told to avoid.
30. **Completion likelihood.** Medium for a local grouper. Low as a trusted code-changing system.

## Idea 16. Release readiness clerk

1. **Name.** Release Clerk.
2. **One line.** Omega checks a sample repository against a release checklist overnight and asks Tirion to fix only checklist items that are code or docs edits.
3. **Problem.** Release checklists are skipped when the team is tired.
4. **Users.** Maintainers cutting a small release.
5. **Why it matters.** A real chore, close to docs drift and CI.
6. **How it works.** Check version files, changelog, tests, and the SonarQube gate. Fix missing changelog entries or failing checks. Leave the release tag to a person.
7. **Agents.** Three: Checklist, Fix Supervisor, Reporter.
8. **Number.** Three.
9. **Roles.** Checklist records pass or fail per item. Supervisor calls Tirion. Reporter writes the morning note.
10. **Collaboration.** The reporter receives the checklist, including failed items.
11. **Tirion.** Edits changelog, docs, or a small failing test.
12. **Omega.** Overnight checklist loop and resume.
13. **SonarQube.** One checklist item is the real gate status.
14. **Why all three.** Workable. The release decision stays human.
15. **Six hours.** Recheck after each fix. Record items that still fail.
16. **Interruption.** Checklist results must be saved per item.
17. **Resume.** Skip items already recorded for this commit SHA.
18. **Output.** Checklist report and pull requests. No automatic tag.
19. **Difference.** Release tools exist. The distinctive part is the honest overnight checklist with Tirion limited to repairable items.
20. **Complexity.** Medium.
21. **Development time.** Three days.
22. **APIs.** GitHub, SonarQube, model provider.
23. **Infrastructure.** Laptop.
24. **Cost.** Low to moderate model usage.
25. **Security.** The clerk must not create tags or publish packages.
26. **Blockers.** Easy to become a script with an agent label. Omega and Tirion must do real work.
27. **Judge verification.** Checklist evidence per item.
28. **Demo.** Clear morning report. Weaker pull-the-plug story unless a Tirion fix is in flight.
29. **Compliance.** Possible.
30. **Completion likelihood.** Medium to high for a checklist. Medium as a competitive agent system.

## Idea 17. Clinic appointment packet clerk

1. **Name.** Packet Clerk.
2. **One line.** Omega assembles overnight appointment packets from administrative records and flags missing forms. It makes no medical decision.
3. **Problem.** Front-desk staff spend the morning assembling packets.
4. **Users.** Clinic administrators.
5. **Why it matters.** Real administrative work.
6. **How it works.** Read a sample schedule, check required forms, and write a packet list.
7. **Agents.** Two: Schedule Reader and Packet Checker.
8. **Number.** Two.
9. **Roles.** Reader loads the sample schedule. Checker lists missing forms.
10. **Collaboration.** Checker receives the schedule.
11. **Tirion.** Would only be the tool used to write the project. The overnight job has no necessary code change.
12. **Omega.** Can run the overnight check.
13. **SonarQube.** Only the hackathon repository gate. The chore does not produce code for SonarQube to judge.
14. **Why all three.** They would be attached because the rules require them. That is the decorative integration this research was told to avoid.
15. **Six hours.** Recheck the sample schedule.
16. **Interruption.** Easy to resume a file read.
17. **Resume.** Reload the schedule.
18. **Output.** A packet checklist.
19. **Difference.** Scheduling software already exists. This research did not survey clinic products in depth because the hackathon fit is already poor.
20. **Complexity.** Low to medium.
21. **Development time.** Two to three days.
22. **APIs.** None required beyond local sample files.
23. **Infrastructure.** Laptop.
24. **Cost.** Low.
25. **Security.** Health-adjacent administrative data. Use only synthetic records.
26. **Blockers.** Weak Tirion runtime role, weak SonarQube role, and privacy risk if real records were used.
27. **Judge verification.** Sample schedule and checklist.
28. **Demo.** Poor fit to the required Tirion and pull-the-plug story.
29. **Compliance.** The numbered rules do not literally forbid it. The scorecard and the stated chore make it a poor entry.
30. **Completion likelihood.** High for a checklist. Low as a Night Shift winner.

## Idea 18. Sensor log night auditor

1. **Name.** Sensor Night.
2. **One line.** Omega reads environmental sensor logs overnight and writes threshold breaches. Tirion is used only if a firmware or parser bug is reproduced.
3. **Problem.** Sensor gaps and threshold breaches are noticed late.
4. **Users.** People operating a small sensor setup.
5. **Why it matters.** Environmental monitoring is a real operations chore.
6. **How it works.** Ingest a local CSV or serial log, flag gaps and breaches, and write a report.
7. **Agents.** Two: Ingest and Auditor.
8. **Number.** Two.
9. **Roles.** Ingest stores readings. Auditor flags breaches.
10. **Collaboration.** Auditor reads the stored window.
11. **Tirion.** Weak runtime role unless the project includes parser code to repair.
12. **Omega.** Natural long-running watch.
13. **SonarQube.** Repository gate only, unless parser fixes are proposed.
14. **Why all three.** Same decorative risk as the clinic clerk.
15. **Six hours.** A real sensor or a recorded file can be read. A generated fake stream must be labelled as a fixture.
16. **Interruption.** Save the file offset.
17. **Resume.** Continue from the offset.
18. **Output.** Breach report.
19. **Difference.** Monitoring dashboards already plot sensor data. This research did not survey those products because the hackathon fit is poor.
20. **Complexity.** Low.
21. **Development time.** Two days.
22. **APIs.** Optional sensor API. None verified on this machine.
23. **Infrastructure.** Laptop. No sensor hardware was verified.
24. **Cost.** Low.
25. **Security.** Low for synthetic data.
26. **Blockers.** No verified sensor source. Weak mandatory-tool fit.
27. **Judge verification.** Raw readings and the report.
28. **Demo.** Weak Tirion story.
29. **Compliance.** Poor fit.
30. **Completion likelihood.** High for a report script. Low as a winner.

## Ideas rejected before scoring theater

These were considered and kept in the list so the rejection is visible:

- A generic chatbot, a PDF summarizer, a task manager, and a basic RAG app. They do not perform an overnight chore with verifiable side effects.
- A multi-agent chat UI with no saved workflow. It fails the pull-the-plug requirement.
- A wrapper around SonarQube Remediation Agent. That product is not on the Free plan, and wrapping it would not show Omega doing the work.

The scorecard scores all 18 ideas above.
