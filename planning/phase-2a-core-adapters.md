# Phase 2A core architecture and integration adapters

Access date: 19 December 2026.

Phase 1.5 passed. Phase 2 implementation is approved. This milestone builds the Redline core and the real integration adapters. It does not scan issues for fixing, run a Tirion code change, reanalyse a fix, or open a pull request.

The intended project repository is `NaitikVerma6776/nightshift`. The disposable Phase 1.5 repository is not the production target.

## Inspection before coding

The workspace already contained:

- Omega 1.5.0 probe scripts, checkpoint saver, secret-redacting run log, and recovery tests
- Planning documents for architecture, agents, Omega, recovery, and the six-hour run
- No product adapters, CLI, issue reader, Tirion supervisor, or pull-request path

Local `nightshift` has no commits. The GitHub repository is public and empty. SonarQube Cloud authentication is valid. The only imported Sonar project is the disposable `NaitikVerma6776_redline-phase15-sonar`. Tirion 0.5.0.983 is installed, and Build resolves to Google `gemini-4-hydrogen`. GitHub CLI is logged in. `GITHUB_TOKEN` is not set in the environment.

## Plan

1. Load configuration from the environment and an optional local `.env`, and keep secret values out of public config, logs, and evidence.
2. Reuse the existing checkpoint saver and redacting log.
3. Add real adapters for SonarQube Cloud, GitHub, Tirion, git worktrees, and Omega checkpoints.
4. Launch Tirion through Omega `SubagentSupervisor`.
5. Refuse the disposable repository as the production target, refuse default-branch writes, and refuse pull-request merges.
6. Prove the adapters with unit tests and a live check against the real services.

## Architectural risks

- `nightshift` is empty and is not imported into SonarQube Cloud. Later phases cannot scan or reanalyse the intended repository until that project exists and has been analysed twice.
- Automatic analysis sees `main` and pull requests. Adapters must keep writes off the default branch.
- `GITHUB_TOKEN` is unset. The GitHub adapter uses the logged-in GitHub CLI when no token is present. An unattended process still needs a credential the process can use without printing it.
- Omega workflow templates did not pass a discovered issue key in the Phase 1.5 combined script. Later workflow steps must pass saved structured output explicitly.
- Tirion coding still depends on the stored Google credential and `gemini-4-hydrogen`. Phase 2A only proved version launch and Build selection.
- The package and some docs still use the NightWatch name. The runtime target and CLI are Redline.

## Architecture implemented

- `src/config.ts` loads Redline configuration and a public view with secret presence only.
- `src/log.ts` redacts Sonar, GitHub, and model secrets.
- `src/paths.ts` defines `runs/`, `evidence/`, and `.omega/` locations.
- `src/adapters/sonar.ts` calls the real SonarQube Cloud API for authentication, projects, issues, analyses, and quality gates. Only gate status `OK` allows a later proposal.
- `src/adapters/github.ts` reads the intended repository and open pull requests. Merge requests are rejected.
- `src/adapters/tirion.ts` reads the installed version and Build model, and launches `tirion --version` through Omega supervision with a reduced environment.
- `src/adapters/git.ts` creates an isolated worktree and refuses the default branch.
- `src/adapters/omega.ts` writes a real Omega checkpoint and run log.
- `src/cli.ts` exposes `config show` and `adapters check`.

## Tests executed

`npm run typecheck` passed.

`npm test` passed: 9 tests, 0 failures.

| Test | Result |
| --- | --- |
| Secret redaction | Passed |
| Public config omits secret values | Passed |
| Disposable Phase 1.5 repository rejected | Passed |
| Quality gate allows only `OK` | Passed |
| GitHub merge request refused | Passed |
| Isolated worktree leaves default-branch SHA unchanged | Passed |
| Live adapter check | Passed |
| Phase 1 probe checkpoint | Passed |
| Crash drill resume | Passed |

Live evidence is in `evidence/phase-2a-adapter-check.json`.

- Started `2026-12-19T03:53:04.747Z`, finished `2026-12-19T03:53:32.043Z`
- Target `NaitikVerma6776/nightshift`
- Sonar authentication valid. Organisation project count 1. Intended project `NaitikVerma6776_nightshift` is absent
- GitHub repository public, default branch `main`, empty, 0 open pull requests
- Tirion `0.5.0.983+a793bae22837`, Build `google` / `gemini-4-hydrogen`
- Omega supervisor launched Tirion and received exit code 0
- Omega checkpoint probe finished with completed nodes `input`, `probe`, `final`

The live check recorded `ok: false` because the intended Sonar project is not imported. That blocker was left in the evidence. No mock Sonar, GitHub, or Tirion service was used.

## Remaining blockers

- `NaitikVerma6776/nightshift` has no commits and is empty on GitHub.
- SonarQube Cloud has no project for `nightshift`. The only project is the disposable Phase 1.5 repository, which Phase 2 will not use as the production target.
- `GITHUB_TOKEN` is unset. Read checks used the GitHub CLI login.
- Issue scanning, triage, Tirion fixes, reanalysis, pull-request creation, the six-hour loop, and the dashboard are not implemented yet.

## Next milestone

Phase 2B: repository scanning and issue triage.

That phase needs a real analysed target. Before or as part of 2B, `nightshift` needs source on a branch strategy that does not treat the disposable repository as production, a SonarQube import, and two analyses so the quality gate is computed. Scanning must read real issue keys. It must not invent findings.
