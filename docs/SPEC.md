# Night Shift crew: build spec

## The chore

Every repo collects SonarQube issues that nobody has time to fix. Each one is small. Together they are a
backlog that never moves. The Night Shift crew works through that backlog overnight on a real codebase
(a copy of Express 5 at `kartikey54/nightshift-express`) and leaves a morning report.

The rule the crew lives by: **every code change is made by Tirion, and nothing is merged until the tests
pass, SonarQube passes the pull request, and a reviewer agent signs off.** Anything risky is left as an
open pull request for a human, never merged.

## Stack

- TypeScript run directly by Node 22.18+ (type stripping, no build step). ESM only. `"type": "module"`.
- Omega (`@future-agi/omega-core`) for agents, workflows, checkpoints and the Tirion worker.
- Tirion CLI (`tirion --prompt ... --format jsonl`) is the only thing that edits the target repo.
- SonarQube Cloud Web API (`https://sonarcloud.io/api/...`) with a token from env `SONAR_TOKEN`.
- `git` and `gh` CLIs for branches and pull requests.
- Tests with `node --test`. No other test framework. Keep runtime deps to omega-core only.
- Models: any `vendor:model` string Omega accepts, from config. Defaults:
  `anthropic:claude-sonnet-5-5` (triage, reporter) and `anthropic:claude-opus-5-5` (reviewer).
  Omega reads `ANTHROPIC_API_KEY` and `ANTHROPIC_BASE_URL` from the environment.

## Layout

```
src/
  cli.ts            entry: `node src/cli.ts <start|resume|status|report|scan>`
  config.ts         load + validate nightshift.config.json (see below)
  log.ts            run log: one human line + one JSONL event per call
  store.ts          atomic JSON read/write (write tmp, rename), file locks not needed
  sonar.ts          SonarQube Cloud client (fetch); pure parsing functions exported for tests
  github.ts         gh wrapper locked to ONE repo from config; refuses any other repo
  git.ts            worktrees and branches in the target checkout
  tirion.ts         Tirion worker: Omega CommandSubagentRunner profile + JSONL result parser
  checks.ts         tests, lint, and diff guards
  agents.ts         the Omega agent specs (triage, reviewer, reporter) and their prompts
  chore-workflow.ts the per-chore Omega workflow (defineWorkflow) and its tools
  shift.ts          the night loop, shift state, resume logic
  report.ts         morning report (markdown + standalone html)
test/               node --test files, fakes only, no network, no real models
runs/               one folder per shift: night-shift.log, events.jsonl, MORNING-REPORT.md/.html
nightshift.config.json
```

## Config (`nightshift.config.json`)

```json
{
  "target": {
    "repoDir": "../target",
    "githubRepo": "kartikey54/nightshift-express",
    "baseBranch": "main",
    "install": "npm ci --no-audit --no-fund --silent",
    "test": "npm test --silent",
    "lint": "npx eslint {files}"
  },
  "sonar": { "url": "https://sonarcloud.io", "organization": "kartikey54", "projectKey": "kartikey54_nightshift-express" },
  "models": { "triage": "anthropic:claude-sonnet-5-5", "reviewer": "anthropic:claude-opus-5-5", "reporter": "anthropic:claude-sonnet-5-5" },
  "tirion": { "command": "tirion", "mode": "build", "access": "workspace", "timeoutMinutes": 25 },
  "shift": {
    "hours": 6.5,
    "maxChores": 30,
    "maxAttempts": 2,
    "pauseBetweenChoresSeconds": 60,
    "rescanMinutes": 30,
    "gateTimeoutMinutes": 20,
    "maxChangedLines": 120,
    "issuesPerChore": 5,
    "autoMergeRisk": "low"
  },
  "runsDir": "runs",
  "stateDir": ".nightshift"
}
```
Validate every field with clear error messages. Paths are relative to the config file.

## Roles (each is a separate, named unit with one job)

1. **Scout** (code, no model). Pulls open issues from SonarQube for the base branch
   (`/api/issues/search?componentKeys=...&resolved=false&ps=500&p=N`, paginate; fields: key, rule,
   severity, type, message, component, line, effort, tags) and rule names (`/api/rules/show?key=`,
   cached). Skips security hotspots and anything under `test/` or `node_modules`. Groups issues into
   candidate chores: same rule + same file, at most `issuesPerChore` issues per chore. Chore id is
   stable: `sq-<rule-slug>-<file-slug>` (so a re-scan after a restart produces the same ids).
2. **Triage** (Omega agent, model `models.triage`). Gets the candidate list (rule, rule name, message,
   file, lines, severity) and returns JSON only: for each chore `{id, decision: "fix"|"skip", risk:
   "low"|"medium"|"high", reason}` plus an ordered list. Deterministic guard after the model: anything
   of type VULNERABILITY or severity BLOCKER is forced to `risk: high`; a chore whose file is not in the
   repo is dropped; the model cannot add ids it was not given. Parse with a tolerant JSON extractor
   (first `{` to last `}`), and fall back to "fix everything as medium, oldest first" if parsing fails
   twice, logging that it did.
3. **Fixer** (Tirion, through Omega's `CommandSubagentRunner`). Runs in a fresh git worktree for the
   chore. The prompt (written to a file, passed as `--prompt @file`) names the rule, its name, each
   issue's file:line and message, and the house rules: fix only these issues, keep behaviour the same,
   no new dependencies, do not touch tests unless an issue is in a test, run the tests. Command:
   `tirion -C <worktree> --prompt @<file> --format jsonl --mode build --access workspace
   --prompt-permission-mode fail-on-ask --session-id <ns-choreId-aN>` and, when resuming a chore whose
   fix step was interrupted, `--resume-existing` so Tirion continues the same session instead of
   starting over. Parse the JSONL stream: final answer text, session id, cost, input/output tokens,
   tool-call count, and any Vortex/SonarQube verification lines (keep them as evidence). The sandbox
   must pass through only PATH, HOME, TMPDIR and the env vars Tirion needs (`CLIPROXY_API_KEY`,
   `SONAR_TOKEN`), nothing else.
4. **Checker** (code). In the worktree: `git diff --numstat` against the base; guard rules: at least one
   file changed; no file outside the chore's files changed except a test file that the fix needs, and
   lockfiles never; no test file deleted; total changed lines <= `maxChangedLines`. Then run lint on
   the changed files and the full test command. Result `{passed, reasons[], testSummary, lintSummary,
   files[], added, removed}` with output tails (last 60 lines) kept for the report.
5. **Gatekeeper** (code). Commits as "nightshift: fix <rule> in <file> (<n> issues)", pushes the
   branch, opens a pull request through `github.ts` (title, body with the issues and the check
   results). Idempotent: if a PR for the branch exists, reuse it; if the branch is already pushed at the
   same commit, do not push again. Then waits for SonarQube's pull request analysis
   (`/api/qualitygates/project_status?projectKey=&pullRequest=`) until status is OK or ERROR or
   `gateTimeoutMinutes` passes, polling every 30 s with backoff. On ERROR it also fetches the new
   issues on the PR (`/api/issues/search?componentKeys=&pullRequest=&resolved=false`) so the next
   attempt can hand them to Tirion.
6. **Reviewer** (Omega agent, model `models.reviewer`, a stronger model than the fixer's helpers). Reads
   the issues, the diff (trimmed to 400 lines), the check result and the gate result. Returns JSON
   `{approve: boolean, risk: "low"|"medium"|"high", summary: string, concerns: string[]}`. Same tolerant
   parsing; unparseable means not approved.
7. **Merger** (code). Merges (squash, delete branch) only if checks passed AND gate is OK AND the
   reviewer approved AND reviewer risk and triage risk are both <= `autoMergeRisk`. Otherwise labels the
   PR `needs-human` and leaves it open. Idempotent: an already merged PR is a success. After a merge,
   the base checkout pulls.
8. **Reporter** (code + Omega agent, model `models.reporter`). Builds the morning report from the shift
   ledger (facts are computed in code; the model only writes the short "Good morning" paragraph and must
   not invent numbers: pass it the numbers and tell it to use only those). See Report below.

## The per-chore workflow (Omega)

Built with `defineWorkflow` from `@future-agi/omega-core`, steps in order, each a `toolStep` except
the reviewer (`agentStep`) so each one is its own superstep and gets its own checkpoint:

`input -> prepare -> fix -> check -> publish -> gate -> review -> merge -> output`

- Conditional work is done inside the tools: if `check` failed, `publish`, `gate`, `review` and `merge`
  return `{skipped: true, reason}` quickly (no side effects) and the outcome is "rejected by checks".
  If gate is ERROR, review and merge skip and the outcome is "gate failed".
- Every checkpoint is saved by an `onEvent` handler to `<stateDir>/chores/<choreId>/a<N>/checkpoint.json`
  (write tmp, rename) BEFORE the next step starts, plus a line in `checkpoints.jsonl`.
- The runner is built the same way in every process (same tools, same agents, same providers).
- The workflow output is the chore outcome: `{choreId, attempt, status: "merged"|"needs_human"|
  "rejected_checks"|"gate_failed"|"review_rejected"|"error", pr?, gate?, checks, review?, tirion,
  startedAt, finishedAt}`.

## The shift (night loop) and the pull-the-plug promise

Shift state lives in `<stateDir>/shift.json` (atomic writes): shift id, started at, ends at, queue
(ordered chore ids with their issues and triage decision), per-chore attempts and outcomes, scan
history, restarts list. `runs/<shiftId>/` holds the log and report.

`start`: create a shift (refuse if an unfinished one exists, tell the user to `resume`), scout,
triage, save, then loop. `resume`: load the shift, log a `system` line
"process restarted, picked up again at chore X (step <name>, <k> of 9)", and continue:
- a chore with a finished outcome is never run again;
- a chore with a saved checkpoint and no outcome is resumed with `runner.resume(workflow, input,
  {checkpoint})` so finished steps are not repeated (the step in flight runs again; every tool is
  idempotent, and Tirion continues its own session with `--resume-existing`);
- otherwise the next queued chore starts.

Loop rules: one chore at a time. After each outcome, append it to the ledger. If a chore failed with
gate_failed or rejected_checks and attempts < maxAttempts, queue a new attempt whose Tirion prompt
includes the failure (test tail, or the new SonarQube issues). Stop starting new chores at `ends at`
or `maxChores`. Every `rescanMinutes`, re-scout and add new candidates (dedupe by id). When the queue is
empty but time remains, wait (sleep with a heartbeat log line every 10 minutes, "nothing to do,
SonarQube rescan in N min") until the next rescan. At the end, check the base branch gate
(`/api/qualitygates/project_status?projectKey=&branch=main`), write the report, and exit 0.
SIGINT/SIGTERM: finish writing state and exit; SIGKILL: state on disk is always consistent.

## Logging

`log.ts` writes to `runs/<shiftId>/night-shift.log` lines like
`2026-12-17 02:41:07  fixer      sq-s3504-lib-router-index: Tirion finished in 3m12s, 4 files, $0.41`
(timestamp, role padded to 10, message) and to `events.jsonl` (ts, role, event, chore, data). Also echo
the human line to stdout. Roles: system, scout, triage, fixer, checker, gatekeeper, sonarqube,
reviewer, merger, reporter.

## Report (`runs/<shiftId>/MORNING-REPORT.md` and `.html`)

Plain, honest, a little warm. Sections:
1. Good morning paragraph (model-written from given facts only).
2. The numbers: hours on shift, chores tried, merged, waiting for you, rejected, SonarQube issues closed
   on main (before vs after from scout counts), quality gate on main now, Tirion cost and tokens, restarts.
3. Needs you: each open PR with link, why it was not merged.
4. Merged while you slept: table (PR, rule, file, issues fixed, lines, tests, gate, reviewer note).
5. What went wrong: every failure, retry, gate failure, timeout and restart, in plain words, with times.
6. Timeline: the key log lines.
The HTML version is one self-contained file, no external assets, readable on a phone.

## Tests (node --test, all offline)

- config validation; sonar parsing and chore grouping (stable ids); triage guard (forced high risk,
  unknown ids dropped, fallback); tirion JSONL parsing (use a recorded sample); checker guards (lockfile,
  deleted test, too many lines, outside files); github wrapper refuses another repo; merge decision table;
  report rendering from a fixture ledger (snapshot-ish assertions on key lines);
- the pull-the-plug test: a child process runs one chore workflow with fake tools where `fix` hangs;
  the test kills it with SIGKILL after the checkpoint for `prepare` is on disk, resumes in-process, and
  asserts `prepare` ran once and the outcome is produced. Use a scripted Omega model provider
  (`liveOrScripted` from `@future-agi/omega-core/testing` if exported, else a tiny fake ModelProvider)
  for the reviewer so no network is used.

## Code quality bar

The repo itself is analysed by SonarQube Cloud and must pass the quality gate. Small functions, no
`any` where a type is easy, no unused code, no duplicated blocks, explicit error handling, no secrets
in code or logs (mask tokens in any logged command line).
