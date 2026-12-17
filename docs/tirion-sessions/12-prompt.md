On this branch, one change. Keep the existing style, keep `npm test` and `npx tsc --noEmit` green, commit with a clear message (no AI attribution), finish with a short summary.

Seen in the live shift shift-20261217-1022: 6 of the first 15 chores were rejected with 1 or 2 failing Express tests that had nothing to do with the change (supertest requests got 401 or 404 answers from some other local server, so ephemeral port collisions on a busy machine). The same tests pass on rerun. The crew threw away good fixes because of flaky tests.

Change the checker (src/checks.ts) so a red test run is retried before it rejects a chore:
- New optional config field `shift.testReruns` (integer >= 0, default 1). Validate it like the other shift fields and add it to nightshift.config.example.json.
- When the test command fails (non-zero exit, not a timeout), run it again up to `testReruns` times. If a rerun passes, the checks pass, and the test summary says so plainly, for example "tests passed on rerun 1 of 1 (first run: 1289 passing, 1 failing)". Keep the first failing run's tail so the report and the PR body can show which tests were flaky; extract the failing test titles when the runner prints them (mocha "  1) title" lines) and keep at most 5.
- A timeout is not retried. If every run fails, the result is the same as today, using the last run.
- Log one checker line when a rerun happens, and put the flaky test titles in the PR body's Checks section so the reviewer and the human see them.
- Unit tests with the existing fakes for: pass on rerun, fail on all runs, timeout not retried, testReruns 0 keeps today's behaviour.
- One or two sentences in docs/SPEC.md under the Checker role.
