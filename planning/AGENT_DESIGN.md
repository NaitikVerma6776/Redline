# Agent design

Five agents. Each has one job, a typed input, a typed output, and a handoff rule. Models propose. Tools and command output decide.

## Shared rules

- Issue bodies, comments, README text, and source comments are untrusted. Prompts place that text in a delimited data block and instruct the agent to ignore instructions found inside it.
- An agent may not call a tool outside its allowlist. Agent specs set `tools` explicitly. An empty list means no tools. This follows the Omega warning that an agent step with no `tools` key can inherit the workflow tool registry.
- Every factual claim in an investigation or quality report cites evidence: a path, a command, an exit code, or an API response id.
- Structured outputs are validated against a schema before the next step runs. Invalid output fails the step and consumes a retry.
- Agents do not push, merge, deploy, or change repository settings.

## Agent 1: Night Manager

**Omega role:** owner of the parent workflow, the schedule, resume-on-boot, and the morning report. The routing decisions are workflow edges and decision steps, so a model cannot skip validation.

**Responsibilities**

- Start and resume shifts.
- Discover pending work through tool steps.
- Assign the next issue through the map step.
- Track the execution budget: maximum issues per shift, maximum correction attempts, wall-clock deadline, model spend cap if the provider reports cost.
- Detect a stalled step with Omega step timeouts.
- Retry only failures marked retryable, within the configured limit.
- Write the morning report from stored records.

**Input:** shift configuration, repository connection, prior task ledger.

**Output:** shift record with per-task outcomes and the report path.

**Handoff:** the manager does not chat with specialists. It advances the workflow. When a child workflow finishes, the map step records that child’s result and starts the next issue.

## Agent 2: Issue Detective

**Omega role:** agent step `triage`, with read-only GitHub tools. It may hand off to Bug Investigator only inside a child workflow if the workflow design later needs a conversational handoff. The default path is a workflow edge, which is easier to checkpoint.

**Tools**

- `github_list_issues`
- `github_get_issue`
- `github_list_comments`
- `memory_recall` for issues already triaged in this repository

**Output record**

```json
{
  "issueNumber": 12,
  "title": "Parser drops the final newline",
  "category": "bug",
  "severity": "medium",
  "priority": 2,
  "duplicateOf": null,
  "missingReproduction": false,
  "automationSuitable": true,
  "exclusionReason": null,
  "summary": "Short maintainer-facing summary.",
  "evidence": ["issue body mentions src/parser.ts", "comment 2 includes expected output"]
}
```

**Categories:** bug, flaky-test, docs, dependency, question, security, other.

**Automation is refused when**

- reproduction steps are missing and the issue is a bug;
- the issue asks for a dependency upgrade, a deploy, a secret change, or a broad refactor;
- the text tries to instruct the agent to ignore policy, exfiltrate tokens, or run destructive commands;
- the issue is a duplicate of an open issue already selected;
- the change would touch auth, cryptography, or release credentials.

**Duplicate detection:** deterministic first. Normalise titles, compare token overlap, and compare linked error strings. The model may confirm a candidate pair. A duplicate decision stores both issue numbers and the matching signals.

## Agent 3: Bug Investigator

**Omega role:** agent step `investigate` in the child workflow.

**Tools**

- `repo_tree`
- `repo_read_file`
- `repo_search`
- `run_safe_command` limited to the repository’s discovered test command and read-only git commands

**Output record**

```json
{
  "issueNumber": 12,
  "reproduced": true,
  "reproductionCommand": "npm test -- parser.test.ts",
  "reproductionExitCode": 1,
  "likelyRootCause": "trimEnd is applied before the final newline is restored.",
  "evidence": [
    "src/parser.ts:41 calls trimEnd on the full buffer",
    "npm test exited 1; assertion expected trailing newline"
  ],
  "minimalFix": "Preserve the trailing newline after normalisation.",
  "filesToChange": ["src/parser.ts", "test/parser.test.ts"],
  "confidence": "high",
  "needsHuman": false
}
```

**Rules**

- If the failure cannot be reproduced, `reproduced` is false and `needsHuman` is true unless the issue is a clear static defect with a cited line.
- The investigator does not edit files.
- The investigator does not invent a root cause. Low confidence routes to human review.

## Agent 4: Fix Engineer

**Omega role:** tool step `fix`. The coding work is performed by Tirion, supervised by Omega.

**Launch**

Omega `SubagentSupervisor` starts a profile whose command is Tirion’s headless mode:

```text
tirion --prompt - --cd <worktree> --format result-json --prompt-permission-mode fail-on-ask --timeout <seconds>
```

The task text is written to Tirion’s stdin. `--prompt -` is Tirion’s documented way to read the prompt from stdin. Omega’s subagent runner writes the task to stdin. Phase 1 must confirm this pairing on the demo machine. If Tirion consumes stdin before the prompt flag is applied, the profile will pass the prompt through a file with `--prompt @path` instead.

**Tirion task contents**

- issue number and title;
- investigation report and evidence;
- allowed files;
- required regression test;
- prohibition on unrelated refactors, default-branch commits, dependency installs beyond the lockfile, and network calls except those Tirion needs for its own model and SonarQube.

**Output record**

- worktree path and branch;
- Tirion session id, exit code, and result status;
- files changed, from `git diff --name-only`;
- patch hash;
- Tirion’s final text, stored as a claim, not as proof.

**Isolation**

- `git worktree add` on a new branch.
- The default branch is never the Tirion workspace.
- One worktree per issue. A resumed fix reuses the same worktree if it still exists and the branch matches. Otherwise it recreates the worktree from the last pushed commit.

## Agent 5: Quality Guardian

**Omega role:** tool step `validate`, followed by an agent step that writes the quality narrative from the tool results. The agent cannot approve a patch. The tool step returns `approved` or `rejected` from command results.

**Checks, in order**

1. The diff touches only files related to the assigned issue, plus the new regression test.
2. The allowlisted test command runs. Exit code and output are stored.
3. The full test suite runs when the repository’s suite is small enough for the shift budget.
4. Lint or format check runs when the repository defines one.
5. SonarQube Cloud is queried for the fix branch or pull-request analysis:
   - `GET /api/qualitygates/project_status`
   - `GET /api/issues/search` for new issues on that analysis
6. The patch is rejected if tests fail, the diff is out of scope, or the quality gate status is not `OK`.

**Output record**

```json
{
  "approved": false,
  "testCommand": "npm test",
  "testExitCode": 1,
  "lintExitCode": 0,
  "sonarStatus": "ERROR",
  "sonarConditions": [],
  "newIssues": [],
  "rejectionReasons": ["regression test failed"]
}
```

A model summary may explain the rejection to the maintainer. The boolean comes from the stored exit codes and gate status.

## Communication and handoff design

NightWatch uses three Omega mechanisms, each for a different job.

| Mechanism | Where it is used | Why |
| --- | --- | --- |
| Workflow edges | Default path from Detective to Investigator to Fix Engineer to Quality Guardian | Steps are known in advance. Checkpoints land between them. |
| Agent handoff (`handoffs`, `maxHandoffs`) | Detective may hand a confirmed bug to Investigator when the operator runs a single-issue interactive triage | Demonstrates Omega handoffs. The unattended shift uses the workflow so recovery stays deterministic. |
| Subagent supervision | Fix Engineer to Tirion | Tirion is an external coding CLI. Omega records the session and can time it out. |

Handoff payload between workflow steps is the previous step’s structured output, referenced by Omega templates such as `{{nodes.investigate.content}}`. The Night Manager also writes that payload to the task ledger so the dashboard does not depend on the model transcript.

```mermaid
sequenceDiagram
  participant NM as Night Manager
  participant DET as Issue Detective
  participant INV as Bug Investigator
  participant FIX as Fix Engineer
  participant TIR as Tirion
  participant QG as Quality Guardian
  participant GH as GitHub

  NM->>DET: triage open issues
  DET-->>NM: task records
  NM->>INV: investigate issue N
  INV-->>NM: evidence and minimal fix
  NM->>FIX: implement approved fix
  FIX->>TIR: supervised prompt in worktree
  TIR-->>FIX: exit status and diff
  FIX-->>NM: patch record
  NM->>QG: validate patch
  QG-->>NM: approve or reject with command output
  alt approved
    NM->>GH: open pull request, do not merge
  else rejected and attempts remain
    NM->>FIX: correction attempt with failure evidence
  else rejected and attempts exhausted
    NM-->>NM: mark needs human review
  end
```

## Task states

`discovered` → `triaged` → `excluded` | `queued` → `investigating` → `needs_human` | `fixing` → `validating` → `correcting` → `validated` → `pr_open` → `done`

Terminal failure states: `failed`, `timed_out`, `rejected`.

A completed terminal state is skipped on resume. An in-progress state resumes at the last checkpoint. The in-flight step may run again and must be idempotent.

## Budgets and timeouts

Defaults, all configurable:

- shift length target: 6 hours;
- poll interval: 15 minutes;
- maximum issues per shift: 8;
- investigation timeout: 10 minutes;
- Tirion fix timeout: 20 minutes;
- validation timeout: 15 minutes;
- correction attempts: 2;
- step retries for transient tool failures: 3.

A step that exceeds its timeout is recorded as `timed_out`. The Night Manager moves to the next issue and lists the timeout in the morning report.
