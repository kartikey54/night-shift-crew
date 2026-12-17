# Night Shift crew: build spec

## The chore

Every repo collects SonarQube issues that nobody has time to fix. Each one is small. Together they are a
backlog that never moves. The Night Shift crew works through that backlog overnight on a real codebase
(a copy of Express 5 at `kartikey54/nightshift-express`) and leaves a morning report.

A second kind of chore is the dependency night watch: one small pull request per outdated npm
package, so upgrades do not pile up either. Every chore has a `kind`: `"sonar"` or `"dependency"`.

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
- Agent models are ordered `vendor:model` specs. Omega reads `ANTHROPIC_API_KEY` and
  `ANTHROPIC_BASE_URL` for its Anthropic providers. A prefix named in `gateways` instead
  uses Omega's OpenAI-compatible chat completions provider.

## Layout

```
src/
  cli.ts            entry: `node src/cli.ts <run|start|resume|status|report|scan>`
  config.ts         load + validate nightshift.config.json (see below)
  log.ts            run log: one human line + one JSONL event per call
  store.ts          atomic JSON read/write (write tmp, rename), file locks not needed
  sonar.ts          SonarQube Cloud client (fetch); pure parsing functions exported for tests
  chores.ts         the Chore tagged union (sonar | dependency) and its titles and descriptions
  deps.ts           dependency scout: `npm outdated --json` into dependency chores
  install.ts        idempotent dependency install in a worktree (stamp file in the chore work dir)
  github.ts         gh wrapper locked to ONE repo from config; refuses any other repo
  git.ts            worktrees and branches in the target checkout
  tirion.ts         Tirion worker: Omega CommandSubagentRunner profile + JSONL result parser
  checks.ts         tests, lint, and diff guards
  agents.ts         the Omega agent specs (triage, reviewer, reporter) and their prompts
  chore-workflow.ts the per-chore Omega workflow (defineWorkflow) and its tools
  shift.ts          the night loop, shift state, resume logic
  report.ts         morning report (markdown and file writing)
  report-facts.ts   facts computed from the ledger for both report formats
  report-html.ts    standalone HTML rendering
  report-voice.ts   spoken voice note text and its macOS `say` rendering
test/               node --test files, fakes only, no network, no real models
runs/               one folder per shift: night-shift.log, events.jsonl, MORNING-REPORT.md/.html/.txt/.m4a
nightshift.config.json
```

## Config (`nightshift.config.json`)

```json
{
  "target": {
    "repoDir": "../target",
    "githubRepo": "kartikey54/nightshift-express",
    "baseBranch": "main",
    "install": "npm install --no-audit --no-fund --no-package-lock --silent",
    "test": "npm test --silent",
    "lint": "npx eslint {files}"
  },
  "sonar": { "url": "https://sonarcloud.io", "organization": "kartikey54", "projectKey": "kartikey54_nightshift-express" },
  "models": {
    "triage": ["anthropic:claude-sonnet-5-5", "proxy:gpt-6.2-sol"],
    "reviewer": ["anthropic:claude-opus-5-5", "proxy:gpt-6.2-sol"],
    "reporter": ["anthropic:claude-sonnet-5-5", "proxy:gpt-6.2-sol"]
  },
  "gateways": { "proxy": { "baseUrl": "http://127.0.0.1:8317/v1", "apiKeyEnv": "CLIPROXY_API_KEY" } },
  "tirion": {
    "command": "tirion", "mode": "build", "access": "workspace", "timeoutMinutes": 25, "permissionMode": "auto-approve-ask",
    "models": [
      { "providerProfile": "anthropic", "baseModel": "claude-opus-5-5" },
      { "providerProfile": "openai_compatible", "baseModel": "gpt-6.2-sol" }
    ]
  },
  "shift": {
    "hours": 6.5,
    "maxChores": 30,
    "maxAttempts": 2,
    "pauseBetweenChoresSeconds": 60,
    "rescanMinutes": 30,
    "gateTimeoutMinutes": 20,
    "maxChangedLines": 120,
    "issuesPerChore": 5,
    "autoMergeRisk": "low",
    "maxDependencyChores": 12,
    "testReruns": 1
  },
  "runsDir": "runs",
  "stateDir": "nightshift-state"
}
```
Validate every field with clear error messages. Paths are relative to the config file.
Chore worktrees live under `<stateDir>/worktrees`, and static file servers (the `send` library behind
`res.sendFile` and `express.static`) refuse any path with a dot-folder segment. So `stateDir` is
rejected when any folder in its resolved absolute path starts with a dot.
Each agent role accepts either a single spec or a nonempty ordered list. `gateways` is optional.
Supply a gateway key through its named environment variable, not in the URL. On fallback Omega
tries the next provider and logs the transition at most once per hour per role. `tirion.models`
is optional; when absent the Tirion CLI uses its configured default.
`tirion.permissionMode` is one of `fail-on-ask`, `allow-and-record`, `auto-approve-ask` (default
`auto-approve-ask`) and is passed to Tirion as `--prompt-permission-mode`. `shift.maxDependencyChores`
(default 12) caps how many dependency chores one shift queues, so the night is not only upgrades.
`shift.testReruns` (integer of 0 or more, default 1) is how many times the checker reruns a failing test run.
`shift.chaosKillAfterMinutes` (default null) proves durability during an unattended run: once per
shift, when that many minutes have passed since the shift started and a chore is in its `fix` or
`gate` step, the crew logs `chaos: killing this process on purpose (SIGKILL) to test resume`, records
the kill in shift.json, and sends SIGKILL to itself. The supervisor restarts it and `run` resumes.

## Roles (each is a separate, named unit with one job)

1. **Scout** (code, no model). Pulls open issues from SonarQube for the base branch
   (`/api/issues/search?componentKeys=...&resolved=false&ps=500&p=N`, paginate; fields: key, rule,
   severity, type, message, component, line, effort, tags) and rule names (`/api/rules/show?key=`,
   cached). Skips security hotspots and anything under `node_modules`; issues in test files are
   included. Groups issues into
   candidate chores: same rule + same file, at most `issuesPerChore` issues per chore. Chore id is
   stable: `sq-<rule-slug>-<file-slug>` (so a re-scan after a restart produces the same ids).
   It also runs `npm outdated --json` in the base checkout (exit code 1 is normal) and makes one
   dependency chore per direct dependency: id `dep-<name>-<latest>`, fields kind `"dependency"`, name,
   current, wanted, latest, bump `"major"|"minor"|"patch"`, section `"dependencies"|"devDependencies"`
   and the current package.json range. If `npm outdated` fails, the scan logs it and goes on with
   Sonar chores only. On every scan the scout also fetches the quality gate on the base branch and
   records it in shift.json (`baseGateChecks`). When it is ERROR, it logs one `sonarqube` line naming
   each failing condition (metric, actual, threshold) and queues a gate chore per failing metric, id
   `gate-main-<metric>`, once per shift, at the front of the queue, with risk medium and no triage call.
   A duplication chore carries the files with new duplicated lines and their duplicated blocks
   (`/api/measures/component_tree?metricKeys=new_duplicated_lines&qualifiers=FIL` and
   `/api/duplications/show`); any other metric carries the new issues on the branch. Its Tirion prompt
   asks for the smallest change that brings the condition back under the threshold, with no test
   assertion changes and no weakened setting, and names the only files the checker lets it change.
2. **Triage** (Omega agent, model `models.triage`). Gets one candidate list with both kinds (Sonar:
   rule, rule name, message, file, lines, severity; dependency: package, section, current, latest,
   bump) and returns JSON only: for each chore `{id, decision: "fix"|"skip", risk:
   "low"|"medium"|"high", reason}` plus an ordered list. Deterministic guard after the model (one
   table, first matching row sets a floor): severity BLOCKER is forced to `risk: high` anywhere; type
   VULNERABILITY is forced high outside `test/` and `examples/`; inside them it is at least medium,
   unless the model said low and the rule is a mechanical one (`javascript:S5332` clear-text URL,
   `javascript:S7773` Number methods, `javascript:S2871` sort compare); a major bump of a runtime
   dependency (`dependencies`) is at least `risk: medium`; a Sonar chore whose file is not in the
   repo is dropped; a package already at latest is dropped; the model cannot add ids it was not given. Parse with a tolerant JSON extractor
   (first `{` to last `}`), and fall back to "fix everything as medium, oldest first" if parsing fails
   twice, logging that it did. Triage runs in batches of at most 12 chores per model call with a
   generous output budget (16,000 tokens); the results are merged into one global order (batch order,
   then the model's order within a batch) and the fallback applies per batch. When a reply cannot be
   parsed, the first 2,000 characters of it go to events.jsonl (masked), not to the human log.
3. **Fixer** (Tirion, through Omega's `CommandSubagentRunner`). Runs in a fresh git worktree for the
   chore, whose dependencies the `prepare` step already installed. For a Sonar chore the prompt
   (written to a file, passed as `--prompt @file`) names the rule, its name, each
   issue's file:line and message, and the house rules: fix only these issues, keep behaviour the same,
   no new dependencies, do not touch tests unless an issue is in a test, dependencies are already
   installed, run the tests. For a dependency chore it says: bump only that package in package.json to
   the exact latest version in the range style the file already uses (`^x.y.z` stays `^`), run the
   install command, adapt code or tests only if the new version requires it, run the tests, no other
   dependency changes, no lockfiles. Both prompts name the exact `target.test` command the checker
   will run, so Tirion does not invent its own variant. Command:
   `tirion -C <worktree> --prompt @<file> --format jsonl --mode build --access workspace
   --prompt-permission-mode <tirion.permissionMode> --session-id <ns-choreId-aN>` and, when resuming a chore whose
   fix step was interrupted, `--resume-existing` so Tirion continues the same session instead of
   starting over. Configured models add `--build-provider-profile` and `--build-base-model`. On a
   rate-limit failure the fixer tries the next model immediately, using a fresh session with an `-m<k>`
   suffix in the same worktree. It preserves the streams and reports the final model and accumulated
   usage. Parse the JSONL stream: final answer text, session id, cost, input/output tokens,
   tool-call count, and any Vortex/SonarQube verification lines (keep them as evidence). The sandbox
   must pass through only PATH, HOME, TMPDIR and the env vars Tirion needs (`CLIPROXY_API_KEY`,
   `SONAR_TOKEN`), nothing else.
4. **Checker** (code). In the worktree: `git diff --numstat` against the base; guard rules for a Sonar
   chore: at least one
   file changed; no file outside the chore's files changed except a test file that the fix needs, and
   lockfiles never; no test file deleted; total changed lines <= `maxChangedLines`. For a dependency
   chore: package.json must change; lockfiles never (the target has none); other files only under
   `lib/`, `test/` and `examples/`; no test file deleted; total changed lines <= `maxChangedLines`.
   The checker does not install, except for a dependency chore, where it reinstalls after package.json
   changed (a failed reinstall fails the checks). Then run lint on
   the changed files and the full test command. Result `{passed, reasons[], testSummary, lintSummary,
   files[], added, removed}` with output tails (last 60 lines) kept for the report. A failing test run
   that did not time out is run again up to `shift.testReruns` times (default 1); if a rerun passes the
   checks pass, the summary says so, and the first run's failing test titles go to the log and the PR body. Any Tirion status
   other than succeeded is a failed check, with one exception: when Tirion finished normally with outcome
   "incomplete" and the diff is not empty, the checker logs that the crew's own checks decide and runs
   them, and the PR body quotes Tirion's final note.
5. **Gatekeeper** (code). Commits as "nightshift: fix <rule> in <file> (<n> issues)", or for a
   dependency chore "nightshift: upgrade <name> <current> -> <latest>" (also the PR title), pushes the
   branch, opens a pull request through `github.ts` (title, body with the issues and the check
   results). Idempotent: if a PR for the branch exists, reuse it; if the branch is already pushed at the
   same commit, do not push again. Every gh call retries transient GitHub failures (HTTP 5xx, GraphQL
   "Something went wrong", rate bursts, timeouts, connection resets) up to 3 times after 15 s, 45 s and
   90 s, and before retrying `pr create` it reuses a PR the failed attempt may have opened. Then waits for SonarQube's pull request analysis
   (`/api/qualitygates/project_status?projectKey=&pullRequest=`) until status is OK or ERROR or
   `gateTimeoutMinutes` passes, polling every 30 s with backoff. On ERROR it also fetches the new
   issues on the PR (`/api/issues/search?componentKeys=&pullRequest=&resolved=false`) so the next
   attempt can hand them to Tirion.
6. **Reviewer** (Omega agent, model `models.reviewer`, a stronger model than the fixer's helpers). Reads
   the issues, the diff (trimmed to 400 lines), the check result and the gate result. Returns JSON
   `{approve: boolean, risk: "low"|"medium"|"high", summary: string, concerns: string[]}`. Same tolerant
   parsing; unparseable means not approved.
7. **Merger** (code). Merges (squash, delete branch) only if checks passed AND gate is OK AND the
   reviewer approved AND the final risk is <= `autoMergeRisk`. The final risk is the reviewer's when the
   reviewer approved, rated it lower than triage did, and every file (the chore's file and all changed
   files) is under `test/` or `examples/`; otherwise it is the higher of the two. Otherwise labels the
   PR `needs-human` and leaves it open. Idempotent: an already merged PR is a success. After a merge,
   the base checkout pulls, and the still-open PRs of earlier attempts of the same chore are closed
   with the comment "Superseded by #N" (idempotent, through `github.ts`).
8. **Reporter** (code + Omega agent, model `models.reporter`). Builds the morning report from the shift
   ledger (facts are computed in code; the model only writes the short "Good morning" paragraph and must
   not invent numbers: pass it the numbers and tell it to use only those). See Report below.

## The per-chore workflow (Omega)

Built with `defineWorkflow` from `@future-agi/omega-core`, steps in order, each a `toolStep` except
the reviewer (`agentStep`) so each one is its own superstep and gets its own checkpoint:

`input -> prepare -> fix -> check -> publish -> gate -> review -> merge -> output`

- `prepare` creates the worktree and runs `target.install` in it. It is idempotent: it skips the
  install when `node_modules` exists and package.json has not changed since the last install, using a
  stamp file (`install-stamp.json`, the package.json hash and the command) in the chore work dir. A
  failed install ends the chore with status `error` before Tirion runs. If three consecutive, distinct
  chores fail at prepare with the same normalized error, the process logs the cause and exits non-zero.
  The third chore remains queued, so the supervisor's restart probes it instead of draining the queue.

- Conditional work is done inside the tools: if `check` failed, `publish`, `gate`, `review` and `merge`
  return `{skipped: true, reason}` quickly (no side effects) and the outcome is "rejected by checks".
  If gate is ERROR, review and merge skip and the outcome is "gate failed".
- Every checkpoint is saved by an `onEvent` handler to `<stateDir>/chores/<choreId>/a<N>/checkpoint.json`
  (write tmp, rename) BEFORE the next step starts, plus a line in `checkpoints.jsonl`.
- The runner is built the same way in every process (same tools, same agents, same providers).
- The workflow output is the chore outcome: `{choreId, attempt, kind, what, status: "merged"|"needs_human"|
  "rejected_checks"|"gate_failed"|"review_rejected"|"error", pr?, gate?, checks, review?, tirion,
  startedAt, finishedAt}`, plus `rule`, `file` and `issues` for a Sonar chore. `what` is one line such
  as "fix javascript:S3504 in lib/router/index.js (4 issues)" or "upgrade debug 2.6.9 -> 4.4.1".

## The shift (night loop) and the pull-the-plug promise

Shift state lives in `<stateDir>/shift.json` (atomic writes): shift id, started at, ends at, queue
(ordered chore ids with their issues and triage decision), per-chore attempts and outcomes, scan
history, restarts list. `runs/<shiftId>/` holds the log and report.

`start`: create a shift (refuse if an unfinished one exists, tell the user to `resume`), check the
baseline, scout, triage, save, then loop.

Baseline: before the first scan, the crew adds a detached worktree of the base branch at
`<stateDir>/worktrees/baseline`, installs, and runs `target.test` with the checker's timeout and reruns
(`shift.testReruns`). It records the result in shift.json (`baseline`) and logs `baseline.finished` with
the test summary. When the tests passed only on a rerun, the result keeps `rerun` and the line names the
flaky test titles. If the tests
are red or time out (or the install fails), it logs `baseline.failed` with the reason and the test tail,
starts no chore and ends the shift; the morning report says plainly that main was red where the crew
runs tests, so nothing was attempted. The worktree is removed afterwards. A recorded baseline is not
run again on resume; one interrupted by a crash is. `resume`: load the shift, log a `system` line
"process restarted after <gap> down, picked up again at chore X (step <name>, <k> of 9); finished steps
are not repeated" (the gap is the restart time minus the last heartbeat), record the restart in
shift.json (time, chore, step, last heartbeat, down time), and continue:
- a chore with a finished outcome is never run again;
- a chore with a saved checkpoint and no outcome is resumed with `runner.resume(workflow, input,
  {checkpoint})` so finished steps are not repeated (the step in flight runs again; every tool is
  idempotent, and Tirion continues its own session with `--resume-existing`);
- otherwise the next queued chore starts.

Loop rules: one chore at a time. After each outcome, append it to the ledger. If a chore failed with
gate_failed or rejected_checks and attempts < maxAttempts, queue a new attempt whose Tirion prompt
includes the failure (test tail, or the new SonarQube issues). Stop starting new chores at `ends at`
or `maxChores`. Every `rescanMinutes`, re-scout and add new candidates (dedupe by id); at most
`maxDependencyChores` dependency chores are queued per shift, the rest are recorded as skipped. When the queue is
empty but time remains, wait (sleep with a heartbeat log line every 10 minutes, "nothing to do,
SonarQube rescan in N min") until the next rescan. At the end, check the base branch gate
(`/api/qualitygates/project_status?projectKey=&branch=main`), write the report, and exit 0.
If every configured option for a role is rate limited, record the pause, log `all models rate limited,
pausing <n> min`, and keep the heartbeat running while waiting. Use the longest `retry after XmYs`
hint (default 5 minutes per missing hint, maximum 30 minutes). Retry the same step without spending
another chore attempt. On restart, honor the remainder of any recorded pause.
SIGINT/SIGTERM: finish writing state and exit; SIGKILL: state on disk is always consistent.

## Logging

`log.ts` writes to `runs/<shiftId>/night-shift.log` lines like
`2026-12-17 02:41:07  fixer      sq-s3504-lib-router-index: Tirion finished in 3m12s, 4 files, $0.41`
(timestamp, role padded to 10, message) and to `events.jsonl` (ts, role, event, chore, data). Also echo
the human line to stdout. Roles: system, scout, triage, fixer, checker, gatekeeper, sonarqube,
reviewer, merger, reporter. At shift start a `system` line records the Tirion permission mode once.
While the shift runs, a heartbeat event goes to events.jsonl every 60 s and `<stateDir>/heartbeat` is
touched (it holds the time). The human log gets a heartbeat line only every 10 minutes on the same
chore: "still working on <chore>, step <name>, <elapsed>". Supervisor templates for launchd and
systemd are in `deploy/`; they call `node src/cli.ts run` and restart it only on a non-zero exit.

## Report (`runs/<shiftId>/MORNING-REPORT.md` and `.html`)

Plain, honest, a little warm. Lead with the duration, merges, PRs waiting for a human and recorded problems.
Follow it with a short greeting written from given facts only. The numbers include chores tried, SonarQube
issues closed on main (before vs after), the base quality gate and restarts. For each merged or waiting
PR, tell a two-line story: what SonarQube or npm said and what Tirion changed; then the tests, gate and
reviewer note. Explain why each waiting PR was held. Group skipped chores by reason under `Left alone on purpose`.
`Cost` gives Tirion's recorded spend per merged PR, input and output tokens, models and rate-limit pauses.
`What went wrong` shows failures, retries, gate failures, timeouts, prepare stops and restarts in plain words.
The numbers include the baseline test summary, and when the gate on main went red during the shift and
whether a merged gate chore fixed it. When the baseline was red, the headline, the greeting
and `What went wrong` say that main was red where the crew runs tests, so nothing was attempted.
The HTML is self-contained, with phone-friendly layout, light and dark modes, status pills and a timeline
bar with colored ticks by outcome. Keep the key log lines as a text timeline.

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
