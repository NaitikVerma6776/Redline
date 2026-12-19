# Sponsor technology research

Access date: 18 December 2026.

Claims are marked **Verified**, **Assumption**, **Unverified**, or **Needs clarification**. Official documentation is preferred over third-party tutorials.

## Tirion

Sources:

- https://www.tirioncode.com/docs/
- https://www.tirioncode.com/docs/automation/
- https://www.tirioncode.com/docs/vortex/
- https://www.tirioncode.com/reference/automate/headless/
- https://www.tirioncode.com/reference/code-intelligence/languages/
- https://www.tirioncode.com/reference/reference/cli/
- https://www.wemakedevs.org/hackathons/nightshift

### Verified capabilities

- Tirion is Sonar’s coding agent. It reads code, edits files, runs commands, and checks the result on a model provider the user chooses.
- It runs on macOS, Linux, and Windows, as a desktop app and a terminal app.
- Default behaviour includes secret masking before model calls, a shell sandbox, and a code map that reduces what the model reads. Sonar says this cuts cost per attempt by 10 to 33 percent. That cost figure is Sonar’s claim.
- Model access: API key, ChatGPT, Claude, GitHub Copilot, or a local server such as Ollama or LM Studio. The hackathon page says 31 providers.
- Language index: 34 families, including JavaScript/TypeScript, Python, Java, Go, Rust, C/C++, C#, Ruby, PHP, shell, PowerShell, SQL, YAML, Terraform/HCL, and Markdown. Files in other languages can still be read and searched as text.
- Headless mode: `tirion --prompt "..."` runs one non-interactive turn and exits. `--prompt -` reads the prompt from stdin. `--cd` selects the workspace. `--timeout` caps the run. `--format result-json` returns `final_text` and `outcome.status`. `--prompt-permission-mode fail-on-ask` refuses permission requests and exits 1.
- Exit codes include 0 completed, 1 failed or stopped short, 75 provider connection lost, 143 timeout or signal.
- SonarQube integration is called Vortex in Tirion docs. When connected, SonarQube guides the agent before edits, analyses changed files when the task completes, and has the agent fix issues the change introduced. Headless runs can take `TIRION_VORTEX_*` variables or a saved `tirion vortex setup`.
- Tirion can expose SonarQube issues and quality gates through Sonar’s hosted MCP server after sign-in.
- Sessions can resume. Tirion has checkpoints, worktrees, permissions, and a CLI.

### What Tirion is not, based on the docs reviewed

- The reviewed docs describe a local coding agent, not a hosted multi-tenant orchestration service.
- Vortex requires the SonarQube organisation or server to offer Vortex. If it does not, prompts continue without Vortex. The WeMakeDevs update says hackathon participants do not need Vortex access for submission.
- Unattended Tirion runs fail closed if a permission prompt would be required and `fail-on-ask` is set. That is a feature, and a runtime constraint.

### Integration role in a winning project

Tirion has two mandatory jobs:

1. **Build-time.** It is the main coding agent used to create the hackathon repository.
2. **Run-time, for the Best integration tier.** Omega hands each code change to `tirion --prompt`, then refuses to treat the change as deliverable until tests and SonarQube pass.

A project that uses Tirion only to write the repo can qualify. It will not reach the Best integration tier.

### Local status on 18 December 2026

- `tirion` was not on PATH in the shell used for this research.
- Tirion must be installed and given a model before it can be the main builder.

## Omega

Sources:

- https://docs.futureagi.com/docs/omega/get-started/installation/
- https://docs.futureagi.com/docs/omega/orchestration/
- https://docs.futureagi.com/docs/omega/orchestration/workflows/
- https://docs.futureagi.com/docs/omega/orchestration/handoffs-and-teams/
- https://docs.futureagi.com/docs/omega/concepts/durability/
- https://docs.futureagi.com/docs/omega/how-to/workflows/resume-after-a-crash/
- https://docs.futureagi.com/docs/omega/orchestration/durable-runs/
- https://docs.futureagi.com/docs/omega/orchestration/scheduling-and-queues/
- https://docs.futureagi.com/docs/omega/orchestration/subagents/
- https://docs.futureagi.com/docs/omega/cookbook/39-crash-safe-workflow/
- https://docs.futureagi.com/docs/omega/cookbook/41-nightly-scheduled-agent/
- https://docs.futureagi.com/docs/omega/cookbook/52-supervise-cli-subagents/
- https://docs.futureagi.com/docs/omega/memory/stores/
- https://www.wemakedevs.org/hackathons/nightshift

### Verified capabilities

- Omega is Apache-2.0. The hackathon page says it works with TypeScript and Python.
- The orchestration runtime used by the official starter is Node.js: `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`. Node.js 22.18 or later is required. The starter says never to install packages from the `@omega` npm scope.
- npm versions observed on 18 December 2026: `npm view @future-agi/omega-core version` and `npm view @future-agi/omega version` both returned `1.5.0`. The installation page fetched the same day still says to install GA `1.0.1` and that `omega --version` prints `1.0.1`. **Pin the version actually installed and record it in the README.**
- Python package `omega-client` calls a running Omega server. It is not the workflow SDK. A Python backend that only uses `omega-client` would not, by itself, be the documented way to author the agent team.
- Agents: `agent`, `createOmega`, `app.run`.
- Handoffs: an agent lists `handoffs`, and `app.run` accepts `maxHandoffs`. The result records `metadata.handoffChain`.
- Teams: `defineTeam` runs agents in a fixed order.
- Workflows: `defineWorkflow`, `agentStep`, `toolStep`, `decisionStep`, `approvalStep`, `waitStep`, `mapStep`, `subworkflowStep`. A checkpoint is taken after each superstep.
- Crash recovery: the application must save `workflow.checkpointed` events. `AgentWorkflowRunner.resume` continues from a saved checkpoint. Finished nodes do not run again. The node that was in flight runs again. `createOmega().runWorkflow` has no resume method. `omega workflow run` saves a run only when it returns.
- Tool journal: a succeeded tool call can be replayed. A call left `started` is indeterminate, and Omega refuses to execute it again under the same run id. The documented recovery is to check the external effect, then continue under a new run id.
- Durable runs, work queues, schedules, and governed processes exist. Open-source schedules do not fire by themselves. The documented pattern is an external clock calling the due-run check, as in cookbook recipe 41.
- Subagents: an external CLI can be supervised with `createShellSubagentProfile`, `LocalSandbox`, and `SubagentSupervisor`. The task is written to the worker’s stdin. The subagents page says CI runs two subagent test files on a Windows runner, that job does not gate merges, and recipes that call `/bin/sh` or `git` need those tools on Windows. Source: https://docs.futureagi.com/docs/omega/orchestration/subagents/
- Memory: `FileMemoryStore` and `SqliteMemoryStore` keep records on disk so a later process can read them. Source: https://docs.futureagi.com/docs/omega/memory/stores/
- Memory: `SqliteMemoryStore` persists across process restarts on one machine.
- Run stores: `FileWorkflowRunStore` and `SqliteWorkflowRunStore`. SQLite stores keep inputs and outputs unencrypted unless a store key is configured. Confirm encryption behaviour against the installed version before relying on it.
- Delivery after recovery is at least once. Exactly-once external effects are the application’s job.

### Authentication and deployment

- Local library use does not require a Future AGI cloud account. Model calls need whichever provider the agents name.
- A laptop process with local SQLite or files is enough for one night shift. No cluster is required.
- `omega` CLI was not on PATH during this research. The library packages can be installed into the project when implementation is approved.

### Limits that affect design

- Checkpoints are not durable unless the application writes them.
- The in-flight step repeats after a crash.
- A journal entry left `started` blocks automatic retry.
- Workflow checkpoints hold data, not code. Resume needs the same agents, tools, and providers.
- Windows subagent supervision must be proven on the demo machine before it is trusted.

## SonarQube

Sources:

- https://docs.sonarsource.com/sonarqube-cloud/administering-sonarcloud/managing-subscription/subscription-plans
- https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/automatic-analysis
- https://docs.sonarsource.com/sonarqube-cloud/standards/managing-quality-gates/introduction-to-quality-gates
- https://docs.sonarsource.com/sonarqube-cloud/standards/ai-code-assurance/quality-gate-for-agentic-ai
- https://docs.sonarsource.com/sonarqube-cloud/appendices/web-api
- https://docs.sonarsource.com/sonarqube-cloud/managing-your-account/managing-tokens
- https://api-docs.sonarsource.com/content/cloud/v1/openapi/apiissues/api_issues_search
- https://api-docs.sonarsource.com/content/cloud/v1/openapi/apiqualitygates/api_qualitygates_project_status
- https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/ci-based-analysis/github-actions-for-sonarcloud
- https://t.me/wemakedevs/2893

### Verified capabilities

- SonarQube Cloud analyses code for bugs, vulnerabilities, code smells, security hotspots, duplication, and, when a coverage report is imported, coverage.
- Free plan: unlimited public projects, up to 5 organisation members, main-branch analysis, and pull-request analysis when the target is `main`. Custom quality gates and custom quality profiles are not on the Free plan.
- Default gate for a new project is Sonar way, which the quality-gate page says is activated by default and read-only. That page says Sonar way has four conditions, then lists reliability rating A, security rating A, maintainability rating A, all new security hotspots reviewed, new-code coverage at least 80 percent, and duplication at most 3 percent. The page’s own count and its list do not match. Treat the listed conditions as the ones to plan for, and read the gate actually assigned to the imported project.
- A fudge factor ignores coverage and duplication until there are at least 20 new lines, and it is on by default.
- Sonar way for agentic AI is a separate built-in gate. It is included on the Free plan. It is recommended for agent-written code. It is not the default.
- Automatic analysis can analyse a GitHub repo without CI. It does not support coverage import, non-main branch analysis, or monorepos. Automatic analysis and CI analysis must not both be enabled.
- Web API authentication uses `Authorization: Bearer <token>`. Free-plan users generate personal access tokens. EU API host is `sonarcloud.io`.
- Useful endpoints: `GET /api/issues/search`, `GET /api/qualitygates/project_status` with `projectKey` and optionally `pullRequest` or `branch`. Gate status values include `OK`, `WARN`, `ERROR`, and `NONE`.
- The API can return HTTP 429 when rate-limited.
- GitHub Actions can fail a job when the gate fails, using `sonar.qualitygate.wait=true`.
- A quality gate may be “Not computed” after the first analysis.

### Paid features not to depend on

Verified from the subscription table:

- Remediation Agent, Hunter Agent, and Sonar Vortex require a separate subscription on top of an annual Team or Enterprise plan.
- Advanced Security, including dependency-risk conditions, is a separate subscription.
- AI CodeFix is a Team-plan feature.

A hackathon project on the Free plan can still read issues and gate status, and can still run analysis on `main` and on pull requests targeting `main`. It should not assume Remediation Agent or Vortex.

### Coverage consequence

If the project uses automatic analysis only, coverage is not imported. Sonar way still lists a coverage condition on new code. After 20 new lines, that condition can fail or be unable to pass as intended. **Assumption:** CI analysis with a coverage report is the reliable way to satisfy an 80 percent new-code coverage condition. Confirm the actual gate on the imported project before submission.

## How the three tools work together

The official Best tier is a loop, not three badges:

1. Omega owns the overnight schedule, the agent handoffs, the checkpoints, and the resume.
2. When a code change is justified, Omega starts Tirion in an isolated workspace.
3. Tirion edits code and can run the project’s tests.
4. Omega’s quality step runs the real test command and reads SonarQube for that pull request or analysis.
5. A pull request is opened only after those checks pass.
6. Nothing is merged by the agents.

SonarQube also has a second, separate job: the hackathon repository itself must pass the event gate on `main`.

## Integration constraints for this laptop

Verified locally on 18 December 2026:

- Windows, about 16 GB RAM.
- Node.js v24.19.0.
- GitHub CLI logged in as `NaitikVerma6776` with `repo` and `workflow` scopes.
- Ollama is installed, with `qwen2.5-coder:1.5b` present.
- Docker Desktop CLI is installed.
- Tirion and the Omega CLI were not on PATH.
- Process environment variables `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GITHUB_TOKEN`, `SONAR_TOKEN`, and `SONARQUBE_TOKEN` were unset. GitHub CLI is logged in, which is separate from an application token in the environment.
- Reported physical memory was 15.2 GB.
- `nvidia-smi` failed for lack of permission, so GPU memory was not re-measured in this session. The user stated an NVIDIA GeForce RTX GPU.

These facts matter for feasibility. They do not select the project by themselves.
