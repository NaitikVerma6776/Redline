# Final project recommendation

Access date: 18 December 2026.

This recommendation follows the rules analysis, sponsor research, 18 scored ideas, and the feasibility check. It is a recommendation only. Application code waits for approval.

## The five requested picks

| Pick | Project | Why |
| --- | --- | --- |
| Best overall | Redline | Highest score, 89. It matches the official Best integration tier and can be finished if Tirion and a capable model are available. |
| Best technically ambitious | Issue triage desk with reproduction and limited Tirion fixes | Broader maintainer workflow. Harder to make trustworthy before 23 December. Score 82. |
| Best low-risk | Docs drift fixer | Highest finish chance. Score 78. Weaker Tirion and SonarQube scoring, and close to the organiser’s published walkthrough. |
| Best use of both tools | Redline | Omega reads SonarQube, hands every code change to Tirion, and opens a pull request only after tests and the SonarQube gate pass. |
| Best compelling demo | Redline | A judge can see a real issue key, a killed process, a resume, a gate result, and a morning report in three minutes. |

## One final recommendation

Build **Redline**.

Redline is an overnight Omega crew for one sample repository. It reads open SonarQube issues, refuses issues outside a written allowlist, hands each accepted code change to Tirion, runs the repository tests, reads the SonarQube quality gate, and opens an unmerged pull request only when those checks pass. In the morning it writes a report of fixes, refusals, and failures.

## Why this is better than the alternatives

Issue triage is more familiar and slightly more useful on paper. Its hard part is reproducing a bug from untrusted issue text. If reproduction fails, the crew becomes a labelling bot, and Tirion has little runtime work.

The pull request babysitter has a strong Tirion loop. It depends on a failing check existing during the run, and on reading CI logs safely.

Dependency night watch is real work. Dependabot and Renovate already open update pull requests. SonarQube Cloud Free does not include Software Composition Analysis, so SonarQube is only the code gate.

The flaky test hunter has the best natural six-hour loop. Accepting a Tirion flake fix is the least reliable step in the top five.

Docs drift can be finished with less risk. It gives judges less to score on Tirion and SonarQube, and the organiser has already published a README-checker walkthrough.

Redline is the idea where the three mandatory technologies are the work queue, the coding step, and the acceptance gate.

## Why judges would care

The scorecard gives 20 points to how Tirion and Omega work together, and the tie-break is that score. The official Best tier is: Omega hands every code change to Tirion, and nothing gets merged until SonarQube passes it. Source: https://www.wemakedevs.org/hackathons/nightshift

The official tech-debt night crew is the same chore: Omega reads SonarQube issues, picks the safe ones, and hands them to Tirion. Redline follows that chore and adds the parts judges can check: refusals, evidence, crash resume, and an honest report.

Sonar’s 25-point criterion asks whether SonarQube issues are found and fixed where judges can see it, and whether the gate passes on real code. Redline’s overnight target and the hackathon repository can both show that.

Future AGI’s 25-point criterion asks for clear roles, handoffs, saved progress, no repeated finished work, and a readable long run. Redline’s workflow is built for that criterion.

WeMakeDevs’ 20-point trust criterion asks whether a real team would leave this running. A crew that refuses unsafe issues and never merges is easier to trust than a crew that pushes every model patch to `main`.

## Why it satisfies the rules

- Built with Tirion, after Tirion is installed and used as the main builder.
- Agents run on Omega workflows, with saved checkpoints and resume.
- Public repository, licence, README, and no secrets.
- `main` must pass the event quality gate. The gate is not weakened.
- Six-hour unattended run with a timestamped log.
- Pull-the-plug demo.
- Video of 3 minutes or less.
- Feedback form at submission.
- Sample repository allowed by the FAQ.
- No employer code.
- No faked logs.

Sources: https://www.wemakedevs.org/hackathons/nightshift/rules and https://www.wemakedevs.org/hackathons/nightshift

## Why Tirion is meaningful

Tirion has two jobs.

1. It is the main coding agent used to build Redline. The demo has to show that.
2. At runtime, Omega starts `tirion --prompt` for each accepted issue. Tirion reads the issue, edits the worktree, and can run tests. The crew does not treat a model message from some other agent as the code change.

Headless flags used by the design are documented: `--prompt`, `--prompt -`, `--cd`, `--timeout`, `--format result-json`, and `--prompt-permission-mode fail-on-ask`. Source: https://www.tirioncode.com/reference/automate/headless/

Vortex is optional. The organiser said Vortex is no longer required for submission. Vortex also requires the SonarQube organisation to offer it, and the subscription table lists Vortex as a separate subscription. Sources: https://t.me/wemakedevs/2893 , https://www.tirioncode.com/docs/vortex/ , https://docs.sonarsource.com/sonarqube-cloud/administering-sonarcloud/managing-subscription/subscription-plans

## Why Omega is meaningful

Omega is the night shift, not a label.

- The workflow orders Issue Reader, Safety Judge, Fix Supervisor, Quality Gatekeeper, and the report.
- Checkpoints are saved by the application after each step.
- Resume continues from the last saved step.
- The in-flight step may run again, so pull-request creation and branch pushes are idempotent.
- The process owns the six-hour interval, because open-source Omega does not fire schedules by itself.

The organiser starter asks for two agents that work together. Redline uses four named roles. The extra roles exist because reading issues, refusing unsafe ones, supervising Tirion, and reading the gate are different jobs. The agent count is not the goal.

## Why SonarQube is essential

SonarQube does three jobs that the product cannot fake:

1. The hackathon repository’s `main` must pass the event gate.
2. The overnight crew’s work queue is the SonarQube issue list.
3. A proposed fix is not opened as a pull request until the quality gate for that change passes.

Remove SonarQube and Redline has no issue source and no acceptance gate. That is the test of a non-decorative integration.

Remediation Agent already fixes Sonar issues for organisations that buy it. Redline does not replace that product. It shows an Omega crew doing a recoverable night shift on the Free plan, with refusals a maintainer can read.

## Why it can run unattended for six hours

The loop polls SonarQube, records the result, and either starts one bounded fix or records that there is no new accepted work. It does not ask a person a question. Tirion is started in fail-closed permission mode. Failures are written to the ledger and the next poll continues.

Six hours of real polls is enough to satisfy an unattended run. A large number of successful fixes is not required by the published rules. Whether judges expect visible fixes during those six hours is still an organiser question. The safe plan is to have real open issues in the sample repository before the run, and to let the crew attempt them.

## Why it can be finished before the deadline

The MVP is one process, one sample repository, four workflow roles, local files, and three external systems: SonarQube, GitHub, and Tirion. It does not need a cluster, a trained model, or a paid Sonar add-on.

The remaining risks are practical:

- Tirion is not installed.
- No hosted model key was present in the process environment.
- The only local model observed is `qwen2.5-coder:1.5b`.
- Coverage may require CI analysis.
- The six-hour run must finish before 23 December 2026 23:59 IST.

If Tirion cannot produce one passing fix in a dry run by 21 December, switch to the docs-drift fallback rather than submit a crew that only writes reports.

## What approval means

Approval authorises implementation of Redline, starting with Tirion installation and a dry run. It does not authorise continuing the earlier NightWatch issue-triage implementation as the submission.

Until that approval, no application code should be written.
