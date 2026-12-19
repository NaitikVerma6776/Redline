# Omega integration

Omega is the execution framework. NightWatch code defines agents, tools, workflows, stores, and the host loop that saves checkpoints. Scheduling, resume, journals, handoffs, and subagent sessions use Omega APIs.

Verify each import against the installed `@future-agi/omega-core` version before writing the call. Docs consulted on 18 December 2026 describe the APIs below. npm currently publishes 1.5.0.

## Packages

```text
npm install @future-agi/omega-core @future-agi/omega-sdk @future-agi/omega-memory
npm install -g @future-agi/omega
```

Node.js 22.18 or later is required. This machine has Node v24.19.0.

Do not install packages from the `@omega` npm scope. The hackathon starter warns that those packages are unrelated.

`omega-client` on PyPI is a client for an Omega server. It is not used for orchestration.

## Capability map

| NightWatch need | Omega capability | Documented API |
| --- | --- | --- |
| Specialist agents | Agents | `agent`, `createOmega`, `app.run` |
| Fixed maintenance pipeline | Workflows | `defineWorkflow`, `agentStep`, `toolStep`, `decisionStep`, `approvalStep`, `workflowEdge` |
| One child run per issue | Map steps | `mapStep`, `maxConcurrency`, resume re-runs only children that did not succeed |
| Conversational specialist transfer | Handoffs | `handoffs` on an agent, `maxHandoffs` on `app.run` |
| Crash recovery | Workflow checkpoints | `AgentWorkflowRunner`, `onEvent` for `workflow.checkpointed`, `runner.resume` |
| Finished-run history | Workflow run store | `SqliteWorkflowRunStore` or `FileWorkflowRunStore` |
| Do-not-repeat side effects | Durable task journal and epochs | journal option on the runtime; `runOmegaDurableTaskEpoch` |
| Long unattended shift | Schedules | `omega durable-task due-run` equivalent in the SDK schedule API; interval cadence |
| Tirion as a worker | Subagents | `createShellSubagentProfile`, `LocalSandbox`, `SubagentSupervisor`, `FileSubagentSessionStore` |
| Cross-shift notes | Memory | `SqliteMemoryStore` |
| Human stop before a risky action | Approval steps | `approvalStep`, waiting checkpoint, resume with `metadata.workflowApprovals` |
| Spend and time limits | Budgets and timeouts | `spendBudget`, step `timeoutMs` |

## What NightWatch will not fake

- A hand-written state machine that is merely logged beside an unused Omega import.
- `app.runWorkflow` alone. That helper runs a workflow, and recovery needs `AgentWorkflowRunner.resume`.
- Assuming `omega workflow run` persisted a killed run. The CLI saves the record when the run returns. A killed process leaves nothing unless NightWatch saved the checkpoint.

## Workflow skeleton

The parent workflow is the Night Manager. The child workflow is one issue.

```ts
import {
  AgentWorkflowRunner,
  SqliteWorkflowRunStore,
  agentStep,
  decisionStep,
  defineWorkflow,
  inputStep,
  mapStep,
  outputStep,
  toolStep,
  workflowEdge,
} from "@future-agi/omega-core";
```

Exact option names will be copied from the installed type definitions. The graph is:

**`maintain-issue`**

1. input
2. `investigate` agent step, Bug Investigator, explicit tool list
3. `decide-fix` decision step
4. `prepare-worktree` tool step
5. `fix` tool step, Tirion supervisor
6. `validate` tool step, Quality Guardian commands and SonarQube
7. `decide-delivery` decision step
8. `open-pr` tool step
9. output

Edges send a rejected validation back to `fix` while `attempts < maxCorrectionAttempts`. Otherwise the issue ends as `needs_human` or `rejected`.

**`night-shift`**

1. input
2. `discover` tool step
3. `triage` agent step, Issue Detective
4. `select` tool step
5. `each-issue` map step over selected issues, `maxConcurrency: 1`
6. `report` agent step, Night Manager, `tools: []`
7. output

Each step is its own superstep. A checkpoint after step N is on disk before step N+1 starts, because the runner awaits `onEvent`.

## Checkpoint saver

Follow the documented crash recipe:

1. On `workflow.checkpointed`, write the checkpoint to a temporary file.
2. Rename the temporary file over the checkpoint file.
3. Append a line to `runs/<shift-id>.jsonl` with timestamp, phase, completed node ids, and next node ids.
4. Also save the run record to `SqliteWorkflowRunStore` when the run returns or waits.

Resume:

1. Read the checkpoint file.
2. Rebuild the same runner: same agents, tools, and provider.
3. Call `runner.resume(workflow, { input: checkpoint.state.input }, { checkpoint })`.
4. Do not call `run` for an unfinished shift.

The resumed run has a new Omega run id. NightWatch keeps a stable `shiftId` in the checkpoint input and in the task ledger, and uses `continueWorkflowRunRecord` when the stored record should keep one identity for the dashboard.

## Side effects

Omega documents at-least-once recovery. The step that was running when the process died runs again.

Every external write uses an idempotency key derived from `shiftId`, repository, issue number, and operation:

| Operation | Key | Replay check |
| --- | --- | --- |
| Create branch | `branch:<repo>:<issue>:<shift>` | If the remote branch exists, reuse it. |
| Push commit | commit SHA recorded after push | If the remote head already equals the recorded SHA, skip the push. |
| Open pull request | `pr:<repo>:<issue>:<head-branch>` | List pull requests for that head. If one exists, return its URL. |
| Comment | not used in v1 | Avoids duplicate comments. |

Succeeded journal entries are replayed. A journal entry left `started` is indeterminate. NightWatch then inspects GitHub or git before deciding whether the effect happened. It does not repeat the write until that inspection finishes.

## Schedule and six-hour execution

Omega’s open-source packages do not fire a clock by themselves. The documented pattern is an external loop that calls the due-run check, then a worker drains the queue.

NightWatch host loop:

1. Wake on the configured interval, default 15 minutes.
2. If a checkpoint is unfinished, resume it. Do not start a second shift.
3. If the schedule epoch is due and no shift is running, start one shift workflow.
4. If the shift is waiting for human approval, leave it waiting and continue the heartbeat log.
5. Append a heartbeat line even when there is no new GitHub work, so the six-hour log shows the process was alive.

The heartbeat records real clock time and the current workflow status. It does not invent completed tasks.

## Tirion supervision

```ts
const tirion = createShellSubagentProfile({
  id: "tirion-fix",
  name: "Tirion",
  command: "tirion",
  args: ["--prompt", "-", "--format", "result-json", "--prompt-permission-mode", "fail-on-ask"],
  timeoutMs: 20 * 60_000,
});

const sandbox = new LocalSandbox({
  mode: "local",
  root: worktreePath,
  inheritEnv: false,
  secretEnv: [/* only the variables Tirion needs */],
});
```

`inheritEnv: false` keeps GitHub and Sonar tokens out of the child unless a variable is explicitly passed. Tirion’s model credential is passed by name. The GitHub token stays in the NightWatch process, which performs the push and the pull-request call after Tirion exits.

Session records go to `FileSubagentSessionStore`. A timed-out Tirion session is `timed_out`, and Quality Guardian does not see a successful patch.

Windows caveat: Omega documents that subagent recipes are weaker on Windows. Phase 1 includes a real supervisor launch of a harmless Node child, then of `tirion --version` once Tirion is installed. If the supervisor cannot start the child, the runtime moves to WSL2.

## Handoffs

The unattended pipeline uses workflow steps because those steps checkpoint cleanly.

A separate Omega handoff path is included for interactive triage:

- Issue Detective is registered with `handoffs: ["bug-investigator"]`.
- `app.run("issue-detective", issueText, { maxHandoffs: 1 })` records `metadata.handoffChain`.
- The dashboard Control Room shows that chain.

The unattended shift still writes an explicit handoff record when the workflow moves from one agent step to the next: from-agent, to-agent, issue number, timestamp, and output digest. That record is produced by the workflow event handler, so the collaboration is visible even when the model itself did not call `omega_handoff`.

## Memory

`SqliteMemoryStore` keeps repository-scoped notes:

- issue number, category, duplicate decision, and the evidence digest;
- files previously implicated by a confirmed root cause.

Memory is advisory. A resumed shift trusts the task ledger and the workflow checkpoint first. Memory does not mark a task complete.

## Approvals

Pull-request creation can run without a human during the night, because the brief asks the system to open pull requests for review and never to merge.

These actions wait on an Omega approval step:

- any command outside the allowlist;
- a fix whose diff touches more files than the investigation named;
- a repository that the operator marked as requiring approval before push.

The waiting checkpoint survives a restart. The operator approves from the dashboard or with `omega workflow approve`.

## Graceful shutdown

On SIGINT or SIGTERM:

1. Stop claiming new issues.
2. Let the current checkpoint write finish. The runner awaits the saver.
3. Write a shutdown line to the run log.
4. Exit. The next start resumes from the saved checkpoint.

A hard kill cannot run this handler. Recovery depends on the last completed checkpoint and on idempotent replay of the in-flight step.

## Verification before Phase 2

Phase 1 is done only when all of these have been executed on this machine:

1. `omega --version` or the installed package version is recorded.
2. A two-step workflow runs with the echo or scripted provider and writes checkpoints.
3. The process is killed after the first step. A new process resumes at the second step. The first step’s side-effect counter stays at 1.
4. A subagent supervisor starts a child process and records the session.
5. The run log contains real timestamps from those runs.

Until that drill passes, agent prompts are not the priority.
