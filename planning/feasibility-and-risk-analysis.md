# Feasibility and risk analysis

Access date: 18 December 2026.

This section asks whether the top five can actually be built and demonstrated before 23 December 2026 23:59 IST. No paid API credits were consumed for this research. No dependencies were installed for the shortlisted products.

## Development environment observed

| Item | Observation | Status |
| --- | --- | --- |
| OS | Windows | Verified on this machine |
| RAM | 15.2 GB reported | Verified |
| GPU | User stated an NVIDIA GeForce RTX GPU. `nvidia-smi` was not successfully re-run in this research pass | User statement, not re-verified here |
| Node.js | v24.19.0 | Verified. Omega docs require 22.18 or later |
| npm | 11.17.0 | Verified |
| Git | 2.52.0.windows.1 | Verified |
| GitHub CLI | Logged in as `NaitikVerma6776` with `repo` and `workflow` scopes | Verified |
| `GITHUB_TOKEN` in the process environment | Unset | Verified. The app will need its own token or a documented use of the logged-in CLI |
| Tirion | Not on PATH | Verified |
| Omega CLI | Not on PATH | Verified |
| Omega npm version | `@future-agi/omega-core` and `@future-agi/omega` both `1.5.0` | Verified by `npm view` |
| Ollama model | `qwen2.5-coder:1.5b` only | Verified |
| Model API keys in the process environment | `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, and `GEMINI_API_KEY` unset | Verified |
| Sonar token in the process environment | Unset | Verified |
| Docker | 29.7.2 | Verified. Not required for the recommended MVP |
| Cursor | Present, because this research is running in it | Observed |

The FAQ says model usage is paid by the team, or a local model can be used. Source: https://www.wemakedevs.org/hackathons/nightshift

A 1.5B local coding model may be enough for short explanations. It is a poor assumption for reliable unattended code fixes. **Assumption, not a measured benchmark.** A stronger local model or a hosted provider is a feasibility requirement for any idea that asks Tirion to change code.

## Shared feasibility

### APIs

| API | Accessible in principle | Credential on this machine | Free tier sufficient? |
| --- | --- | --- | --- |
| SonarQube Cloud Web API | Yes, public documentation | Token unset | Public projects are free. Source: subscription plans and hackathon FAQ |
| GitHub REST API | Yes | CLI login exists. App token unset | 5,000 authenticated requests per hour. Enough for a 15-minute poll |
| Tirion | Installable on Windows | Not installed | Free while in beta, per the hackathon page |
| Omega | Installable from npm | Packages may already be present from earlier local work. CLI not on PATH | Open source |
| Model provider | Depends on the account | No hosted key observed | Local Ollama is available with a small model |

### Laptop

All five shortlisted ideas can run on this laptop if:

- the sample project is small;
- only one Tirion process runs at a time;
- the machine does not sleep during the six-hour run;
- Docker and a cluster are not required.

Config drift was excluded from the top five partly because a real cluster was not verified.

### Six hours

Realistic if the crew polls and records real results. Unrealistic if the plan depends on dozens of successful autonomous fixes. The six-hour log can be honest with a small number of attempted fixes and many recorded polls.

The laptop must stay awake. Windows sleep during the run would interrupt the process. Recovery can resume after sleep only if the process is started again. The qualification rule says the agents must run unattended. A sleep that stops the process is a failed unattended run unless the process itself survives. **Requires a local power-setting check before the qualification run.**

### Crash recovery

Feasible for all five, because Omega’s resume path is documented. It is not automatic. The application must save checkpoints. Windows process kill should be tested on this machine before the demo. A previous local probe in this workspace exercised Omega resume with a keyless model. That probe is not the product, and it does not prove Tirion recovery.

### Deadline

Today is 18 December 2026. Submissions close 23 December 2026 23:59 IST. Source: https://www.wemakedevs.org/hackathons/nightshift/schedule

The six-hour run, the crash demo, the video, the SonarQube gate, and the feedback form all have to finish before that deadline. Implementation has to be stable before the qualification run starts. A safe internal cutoff is to start the six-hour run no later than the morning of 23 December, and earlier if the first run fails.

### Existing workspace code

This folder already contains NightWatch planning files, a README, and Omega probe scripts. That work assumed an issue-triage product before this comparison. The current instruction is to wait for approval before application code. The existing probe must not be submitted as the hackathon project. If the approved project is not issue triage, the product code should be written with Tirion after approval. Whether judges will accept earlier assistant-written files is **question 5** in the rules analysis.

## Idea-by-idea feasibility

### Redline

| Question | Answer |
| --- | --- |
| APIs accessible? | Yes: SonarQube issues and gate, GitHub, Tirion headless, Omega |
| Credentials available now? | GitHub CLI yes. Sonar token, Tirion, and a strong model no |
| Free tiers sufficient? | Yes for public SonarQube Cloud, if CI analysis can be configured without a paid plan. CI analysis on a public GitHub repository is the documented path when coverage is required |
| Paid services required? | No, if a local or already-available model is strong enough. Vortex and Remediation Agent are not required and should not be assumed |
| Runs on this laptop? | Yes, for one sample repository |
| Six hours realistic? | Yes, as a poll-and-fix loop with recorded refusals |
| Recovery realistic? | Yes, if checkpoints and idempotent pull requests are implemented |
| Integrations demonstrable? | Yes, if Tirion is installed and one issue can be fixed in a dry run |
| Finish before 23 December? | Yes for the MVP, if work starts after approval on 18 or 19 December and the model can fix at least one real issue |

Risks:

- Tirion install or provider setup slips a day.
- The small Ollama model cannot produce a passing fix.
- Automatic analysis leaves the coverage condition unmet after 20 new lines.
- SonarQube analysis of a new pull request is slower than the demo.
- Many other teams will build the same official idea.

Mitigations:

- Install Tirion and choose the model before writing product code.
- Dry-run one issue by hand with Tirion before trusting the overnight loop.
- Use CI analysis and a coverage report for the hackathon repository.
- Keep the allowlist small.
- Compete on evidence and recovery, not on the number of issues fixed.

### Issue triage desk

| Question | Answer |
| --- | --- |
| APIs accessible? | GitHub issues API is accessible |
| Credentials? | Same GitHub gap as Redline |
| Free tier? | Yes |
| Laptop? | Yes |
| Six hours? | Polling is realistic. Successful reproductions are not guaranteed |
| Recovery? | Feasible, with extra care for duplicate comments |
| Finish before deadline? | A labelling desk can finish. A trustworthy reproducer plus Tirion fixes is the schedule risk |

Risks:

- Issue text as shell input.
- Seeded issues looking like fake overnight traffic.
- Tirion unused if no bug is reproduced.

This idea is feasible as a narrower desk. It is a weaker deadline bet than Redline if the goal is a gated code change.

### Pull request babysitter

| Question | Answer |
| --- | --- |
| APIs accessible? | GitHub checks and logs are accessible with the right token scopes. Exact log-download permissions were not tested in this research |
| Credentials? | Not fully prepared |
| Free tier? | Public repository checks are usable. SonarQube pull-request analysis requires the target to be `main` on the Free plan |
| Laptop? | Yes |
| Six hours? | Yes, if open pull requests exist |
| Recovery? | Feasible |
| Finish before deadline? | Medium. The crew is smaller than issue triage, but it depends on check logs and a real failure |

Risks:

- No failing pull request during the six-hour window.
- Pushing to the wrong branch.
- Actions log format changes.

### Dependency night watch

| Question | Answer |
| --- | --- |
| APIs accessible? | npm registry is public. This was not live-queried in this research |
| Credentials? | GitHub and model, same as the others |
| Free tier? | Yes for public packages |
| Paid SCA? | SonarQube SCA is not on the Free plan. Do not plan around it |
| Laptop? | Yes |
| Six hours? | Yes |
| Recovery? | Feasible |
| Finish before deadline? | Medium. One patch update can work. A general updater is how Dependabot already wins on completeness |

Risks:

- Lockfile updates fail on Windows.
- Tests break.
- Tirion edits the wrong dependency.

### Flaky test hunter

| Question | Answer |
| --- | --- |
| APIs accessible? | Mostly local |
| Credentials? | Needed only when a pull request is opened |
| Free tier? | Yes |
| Laptop? | Yes, if the suite is fast |
| Six hours? | The rerun loop is the most natural six-hour job in the top five |
| Recovery? | Feasible with an append-only ledger |
| Finish before deadline? | Detection can finish. A trusted fix may not |

Risks:

- The suite is slow.
- The sample flake is artificial and the README fails to say so.
- Tirion deletes or skips the test.

## Cross-cutting risks

| Risk | Likelihood | Effect | Response |
| --- | --- | --- | --- |
| Tirion not installed | Current fact | Cannot honestly claim the project was built with Tirion | Install before product implementation |
| Weak local model | High if no stronger model is available | Fixes fail, gate fails, demo fails | Choose a stronger model before the dry run |
| Coverage gate | Medium | `main` fails after the codebase grows | CI analysis with coverage. Do not weaken the gate |
| Event gate name unknown | Medium | Planning against the wrong conditions | Read the gate on the imported project and ask organisers |
| Laptop sleep | Medium | Six-hour run stops | Disable sleep for the qualification window |
| Windows subagent limits | Medium | Tirion supervision fails | Prove one headless Tirion run from the Node process before building the rest |
| Prior non-Tirion code in the workspace | Medium | Qualification challenge | Disclose tools in the README. Prefer Tirion for the approved implementation |
| Staged demo | High if the team rushes | Disqualification | Record the real crash and use the real log |
| Six-hour run fails late | Medium | No time to rerun | Start the qualification run on 22 December |

## Feasibility conclusion

The strongest idea that is still realistic is Redline, and only after three blockers are cleared: Tirion installed, a model that can fix a sample issue, and a SonarQube project whose gate and analysis method are known.

The lowest-risk idea is docs drift. It can be finished on this laptop with a small local model. It is the fallback if Tirion cannot produce a reliable code fix by 21 December.

Issue triage, the babysitter, dependency watch, and flake hunting can be built. Each one adds a failure mode that Redline does not need: untrusted issue commands, missing failing pull requests, lockfile breakage, or unreliable flake fixes.
