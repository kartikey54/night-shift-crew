# Night Shift crew

**A crew of Omega agents that pays down a repo's SonarQube backlog while you sleep.**
Tirion makes every code change. Nothing merges until the tests pass, SonarQube Cloud passes the pull
request and a second model signs off. Anything risky stays open for a human.

Built for the WeMakeDevs Night Shift hackathon with **Tirion** (it wrote the crew), **Omega** (it runs the
crew) and **SonarQube Cloud** (it gates every merge).

| | |
|---|---|
| Demo video (under 3 min) | [night-shift-demo.mp4](https://github.com/kartikey54/night-shift-crew/releases/tag/demo) |
| Target repo the crew works on | [kartikey54/nightshift-express](https://github.com/kartikey54/nightshift-express) (a copy of Express 5) |
| SonarQube Cloud, target | [kartikey54_nightshift-express](https://sonarcloud.io/summary/overall?id=kartikey54_nightshift-express) |
| SonarQube Cloud, this repo | [kartikey54_night-shift-crew](https://sonarcloud.io/summary/overall?id=kartikey54_night-shift-crew) |
| The 6 hour run log | [`runs/shift-20261217-1022/`](runs/shift-20261217-1022/) ([morning report](runs/shift-20261217-1022/MORNING-REPORT.md), [voice note](runs/shift-20261217-1022/MORNING-REPORT.m4a)) |
| The night it failed | [`runs/shift-20261217-0102/`](runs/shift-20261217-0102/MORNING-REPORT.md) |

## What happened on the night

Four shifts, all logged in [`runs/`](runs/), all on the same Express 5 copy:

| Shift | What it was | Result |
|---|---|---|
| [`shift-20261217-0102`](runs/shift-20261217-0102/MORNING-REPORT.md) | first overnight run, 6h48m | **0 merged of 15.** Every worktree sat under a dot folder and Express's `send` refuses dot paths, so 60 tests failed everywhere. The report said so. |
| [`shift-20261217-0945`](runs/shift-20261217-0945/MORNING-REPORT.md) | 24 min proof run after the fix | 3 merged ([#4](https://github.com/kartikey54/nightshift-express/pull/4), [#5](https://github.com/kartikey54/nightshift-express/pull/5), [#6](https://github.com/kartikey54/nightshift-express/pull/6)), 8 SonarQube issues closed |
| [`shift-20261217-1022`](runs/shift-20261217-1022/MORNING-REPORT.md) | **the 6h45m unattended run** under launchd | **11 merged**, 8 left open for a human, 6 rejected by checks, 3 lost to a GitHub outage, **14 SonarQube issues closed** (66 to 52) |
| [`shift-20261217-1713`](runs/shift-20261217-1713/pull-the-plug-terminal.txt) | recorded pull-the-plug test | `kill -9` while waiting for the SonarQube gate, restart picked up at step 6 of 9, merged [#28](https://github.com/kartikey54/nightshift-express/pull/28) |

Across the shifts the crew merged 15 pull requests into the target and SonarQube's open issue count on `main`
went from 74 to 50. The quality gate on `main` is passing.

Merged in the 6 hour run: [#7](https://github.com/kartikey54/nightshift-express/pull/7) S5332 clear-text URL,
[#8](https://github.com/kartikey54/nightshift-express/pull/8) S7773 `Number.parseFloat` in `lib/utils.js`,
[#9](https://github.com/kartikey54/nightshift-express/pull/9), [#10](https://github.com/kartikey54/nightshift-express/pull/10),
[#11](https://github.com/kartikey54/nightshift-express/pull/11), [#12](https://github.com/kartikey54/nightshift-express/pull/12),
[#22](https://github.com/kartikey54/nightshift-express/pull/22) S7773 Number methods,
[#14](https://github.com/kartikey54/nightshift-express/pull/14) S9383, [#16](https://github.com/kartikey54/nightshift-express/pull/16) S8786 regex,
[#21](https://github.com/kartikey54/nightshift-express/pull/21) S6671 Promise rejection reason,
[#26](https://github.com/kartikey54/nightshift-express/pull/26) supertest 6.3.4 to 7.3.2.
Left open for a human, on purpose: a workflow permissions change (risk high), major upgrades the reviewer did not
approve (nyc, range-parser, statuses) and a fix SonarQube's gate failed.

## What the agents do

```mermaid
flowchart LR
  S[Scout<br/>SonarQube API + npm outdated] --> T[Triage<br/>Omega agent]
  T -->|safe chores, ordered| F[Fixer<br/>Tirion, own worktree]
  F --> C[Checker<br/>diff guards, lint, full tests]
  C -->|pass| G[Gatekeeper<br/>PR + SonarQube PR gate]
  C -->|fail| Q[(retry once with<br/>the failure in the prompt)]
  G -->|gate OK| R[Reviewer<br/>Omega agent, second model]
  G -->|gate ERROR| Q
  R -->|approve, low risk| M[Merger<br/>squash merge]
  R -->|risky| H[needs-human label,<br/>PR left open]
  M --> P[Reporter<br/>morning report + voice note]
  H --> P
```

| Role | What it is | Its one job |
|---|---|---|
| Scout | code | Pull open SonarQube issues for `main` and `npm outdated`, group them into chores (same rule, same file). |
| Triage | Omega agent | Decide fix or skip and a risk class for each chore. Code then applies hard floors (blockers, vulnerabilities, major runtime bumps). |
| Fixer | Tirion, headless, through Omega's `CommandSubagentRunner` | Make the change in a fresh git worktree. Gets only `PATH`, `HOME` and two env vars. |
| Checker | code | Guard the diff (only the chore's files, no lockfiles, no deleted tests, size limit), lint, run the full test suite. |
| Gatekeeper | code | Commit, push, open the PR, wait for the SonarQube Cloud quality gate on that PR. |
| Reviewer | Omega agent, a second model | Read the issues, diff, checks and gate, then approve or not with a risk class. |
| Merger | code | Squash merge only if checks passed, gate is OK, the reviewer approved and risk is low. Otherwise label `needs-human`. |
| Reporter | code + Omega agent | Morning report in Markdown, HTML and a spoken voice note. Numbers come from the ledger, never from the model. |

Each chore is one Omega workflow: `input -> prepare -> fix -> check -> publish -> gate -> review -> merge -> output`.
Every step is a checkpoint written to disk before the next one starts.

## Pull the plug

Kill the process at any point (`kill -9`, close the terminal, pull the power). Start it again with
`node src/cli.ts run`. It loads `shift.json`, logs how long it was down, and resumes the chore in flight
from its last checkpoint. Finished chores are never run again, finished steps are not repeated, and Tirion
continues its own session with `--resume-existing`. Every side effect is idempotent: an existing branch,
pull request or merge is found and reused.

Recorded run, driven by [`deploy/demo/pull-plug.sh`](deploy/demo/pull-plug.sh) under `script` (raw recording: [`pull-the-plug.typescript`](runs/shift-20261217-1713/pull-the-plug.typescript), readable copy: [`pull-the-plug-terminal.txt`](runs/shift-20261217-1713/pull-the-plug-terminal.txt)). The `$` lines are the script echoing each command before it runs it:

```
17:15:29  gatekeeper sq-s5332-test-res-redirect-4: pull request #28
$ kill -9 18454    # pull the plug in the middle of the job
$ node src/cli.ts run --config plug.config.json    # start it again
17:15:41  system     process restarted after 6s down, picked up again at chore sq-s5332-test-res-redirect-4 (step gate, 6 of 9); finished steps are not repeated
17:16:11  sonarqube  sq-s5332-test-res-redirect-4: quality gate on #28 is OK
17:16:21  merger     sq-s5332-test-res-redirect-4: merged #28
```

The first overnight shift also killed itself on purpose (`chaosKillAfterMinutes`) while Tirion was working;
launchd restarted it 4 seconds later and it picked up at step `fix` with Tirion's own session resumed.
`test/pull-the-plug.test.ts` does the same with a real SIGKILL in CI.

## Honest notes

- **Night one merged nothing.** Fifteen chores, zero merges. The cause was ours: chore worktrees lived in
  `.nightshift/`, and `send` refuses dot-folder paths, so 60 static-file tests failed in every worktree. Tirion
  fixed it ([#2](https://github.com/kartikey54/night-shift-crew/pull/2)): no dot-folder state dir, and the crew
  now tests `main` where it runs tests before it touches anything. If `main` is red there, it stops and says so.
- **Flaky tests on a busy machine.** In the 6 hour run, 6 chores were rejected by 1 or 2 unrelated supertest
  failures (401 and 404 answers from other local servers). The checker now reruns a red suite once and names
  the flaky tests in the PR ([#5](https://github.com/kartikey54/night-shift-crew/pull/5), [#7](https://github.com/kartikey54/night-shift-crew/pull/7)).
- **GitHub had a 5 minute outage.** `gh pr create` returned HTTP 500 and three chores that had passed every check
  ended as errors. gh calls now retry transient failures and reuse a PR GitHub opened anyway ([#6](https://github.com/kartikey54/night-shift-crew/pull/6)).
- **Each PR passed its gate, but main did not.** The 6 hour run ended with the gate on `main` at ERROR: two
  small test PRs each passed, together they added duplicated lines. The morning report flagged it, and Tirion
  fixed it in [#27](https://github.com/kartikey54/nightshift-express/pull/27) and [#29](https://github.com/kartikey54/nightshift-express/pull/29).
  The crew now checks the gate on `main` at every scan and queues a gate chore for Tirion when it goes red
  ([#9](https://github.com/kartikey54/night-shift-crew/pull/9)).
- **The queue ran dry.** By noon triage had nothing left it judged safe, so the last hours of the run were
  rescans every 30 minutes. That is the crew doing its job, not a crash, but it means the 6 hour run had no
  restart: the pull-the-plug test was recorded separately.

## Run it

- Node 22.18 or newer. No build step: `node src/cli.ts` runs the TypeScript directly.
- `npm install`
- `gh` logged in, `git` with push access to the target repo, the `tirion` CLI on `PATH`.
- A SonarQube Cloud project for the target repo with automatic analysis on.
- Copy `nightshift.config.example.json` to `nightshift.config.json` and `.env.example` to `.env`, then fill them in.

```
node src/cli.ts scan     # dry run: scout and triage, print the plan, change nothing
node src/cli.ts run      # resume the unfinished shift, else start a new one (what a supervisor calls)
node src/cli.ts status   # where the shift is
node src/cli.ts report   # write the morning report again
```

For an unattended night, run it under launchd or systemd: see [`deploy/`](deploy/). The supervisor
restarts it only on a crash; exit 0 means the shift is over.

Tests: `npm test` (all offline; git, gh, SonarQube, Tirion and the models are faked; includes a real
SIGKILL pull-the-plug test). Types: `npx tsc --noEmit`.

## How it was built

Tirion wrote this repo in 16 logged headless sessions, plus 2 on the target to fix its main gate. The prompts and full JSONL streams are in
[`docs/tirion-sessions/`](docs/tirion-sessions/): plan, build, review rounds, fixes for the SonarQube
issues SonarQube found on this repo, and the fixes for what went wrong on the first night.

Tools used: Tirion (all code in this repo and every change on the target), Omega (`@future-agi/omega-core`),
SonarQube Cloud, GitHub and `gh`, Node.js. A local model proxy routes the model calls. Claude Code was used
to drive the setup, run the shifts and edit this README and the demo video.

## License

Apache 2.0. See [LICENSE](LICENSE).
