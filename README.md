# Night Shift crew

An overnight crew of Omega agents that works through a repo's SonarQube backlog. Tirion makes every
code change. Nothing is merged until the tests pass, SonarQube passes the pull request and a reviewer
agent signs off. Anything risky stays open for a human. Besides SonarQube issues, it also opens one
upgrade pull request per outdated npm package (the dependency night watch). See `docs/SPEC.md`.

## Setup

- Node 22.18 or newer. No build step: `node src/cli.ts` runs the TypeScript directly.
- `npm install`
- `gh` logged in, `git` with push access to the target repo, and the `tirion` CLI on `PATH`.
- Copy `nightshift.config.example.json` to `nightshift.config.json` and edit it.
- Environment: `SONAR_TOKEN`, `ANTHROPIC_API_KEY` (and `ANTHROPIC_BASE_URL` if needed),
  plus `CLIPROXY_API_KEY` if Tirion needs it. Tirion gets only `PATH`, `HOME`, the temp vars,
  `SONAR_TOKEN` and `CLIPROXY_API_KEY`.

## Commands

```
node src/cli.ts run      # resume the unfinished shift, else start a new one (what a supervisor calls)
node src/cli.ts start    # scout, triage, then work through the queue until the shift ends
node src/cli.ts resume   # continue an interrupted shift from its checkpoints
node src/cli.ts status   # print the current shift summary
node src/cli.ts report   # write the morning report again
node src/cli.ts scan     # dry run: scout and triage, print the plan, change nothing
```

Add `--config <path>` to use another config file. Each shift writes `runs/<shiftId>/night-shift.log`,
`events.jsonl`, `MORNING-REPORT.md` and `MORNING-REPORT.html`. State lives in `nightshift-state/`.
See `runs/README.md` for what each run file holds. Copy `.env.example` to `.env` for the env vars.

The report also writes `MORNING-REPORT.txt`, a short voice note to read aloud. On macOS the crew
renders it to `MORNING-REPORT.m4a` with `say`, and the HTML report plays it. Without `say` the
report is still written.
Chore worktrees live under the state dir, so its path must not contain a folder whose name starts
with a dot: static file servers such as `send` refuse those paths and the target's tests fail there.
The config loader rejects such a `stateDir`.

## Tests

```
npm test    # node --test "test/**/*.test.ts"
```

All tests are offline. git, gh, SonarQube, Tirion and the models are faked. The pull-the-plug test
kills a running chore with SIGKILL and checks that the resumed run does not repeat finished steps.
