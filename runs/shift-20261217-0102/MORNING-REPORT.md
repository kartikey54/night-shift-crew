# Morning report: shift-20261217-0102

**6h 48m on shift: 0 fixes merged, 0 waiting for you, 24 things went wrong**

Good morning! In 6.8 hours the bot tried 15 chores and all 15 were rejected, so nothing merged and nothing is waiting for you. Main&#39;s quality gate is still OK, the 74 SonarQube issues are still 74, and the night cost $3.76393 with 0 errors.

## The numbers

- Hours on shift: 6.8
- Chores tried: 15 (15 attempts)
- Merged: 0
- Waiting for you: 0
- Rejected: 15
- Errors: 0
- Skipped: 20
- SonarQube issues closed on main: 0 (74 open before, 74 now)
- Quality gate on main now: OK
- Restarts: 1

## Cost

- Tirion cost: $3.76393
- Tirion cost per merged PR: Not applicable (no merges)
- Tirion tokens: 3297808 in, 49401 out
- Tirion models reported: claude-opus-5-5
- Rate limit pauses: 0 (0s recorded wait)

Tirion totals include all model runs recorded within each fix attempt. The ledger may only name the last model used in an attempt.

## Needs you

Nothing recorded.

## Merged while you slept

Nothing recorded.

## Left alone on purpose

- **2** over the limit of 12 dependency chores: dep-statuses-3.0.0, dep-type-is-3.0.0
- **2** The tests assert exact Location header encoding for http URLs. Changing the scheme would alter the test semantics.: sq-s5332-test-res-location-2, sq-s5332-test-res-location-3
- **1** Committing a lockfile is a repo-wide policy decision, not a code fix, and the project may deliberately avoid lockfiles.: sq-s8564-package
- **1** Going from 8 to 10 requires migrating from eslintrc to flat config and likely updating rules and plugins. That is a config rewrite, not a small PR.: dep-eslint-10.16.0
- **1** Locking dependencies means adopting a lockfile or npm ci. That is a project policy decision and not a small isolated fix.: sq-s8543-github-workflows-ci
- **1** Runtime dependency jumping from 0.7.2 to 2.0.2, skipping 1.x. It likely changes cookie parse/serialize validation and option handling, altering observable cookie behaviour and needing a compatibility review.: dep-cookie-2.0.2
- **1** Runtime dependency that generates ETag header values. A major change may alter generated tags and client caching behaviour, so it needs a deliberate review.: dep-etag-2.0.0
- **1** Same as the ci.yml issue: it depends on the lockfile policy, and the publish workflow is sensitive.: sq-s8543-github-workflows-npm-publish
- **1** Same as the ci.yml issue: it depends on whether the project commits a lockfile, which is a design decision.: sq-s8543-github-workflows-legacy
- **1** Same as the other session example: replacing the secret means choosing a config approach, which goes beyond a small mechanical fix.: sq-s6437-examples-session-redis
- **1** The &#39;latest&#39; version (1.3.9) is lower than the current 2.0.0, so this would be a downgrade of a runtime dependency, not an upgrade.: dep-accepts-1.3.9
- **1** The hard-coded example secret needs a design decision (env var, generated secret, or documented placeholder), which alters how the example runs.: sq-s6437-examples-session-index
- **1** The http URLs are test inputs for header handling. Switching to https could change what the tests verify, and no real insecure traffic is involved.: sq-s5332-test-req-get
- **1** The IP is a deliberate test fixture for host and proxy handling. Replacing it adds churn, and the issue should be marked as a false positive rather than fixed in code.: sq-s1313-test-req-host
- **1** The IP is a deliberate test fixture for hostname and proxy handling. The issue should be marked as a false positive rather than fixed in code.: sq-s1313-test-req-hostname
- **1** The IP is a deliberate test fixture for trust proxy behaviour. The issue should be marked as a false positive rather than fixed in code.: sq-s1313-test-req-protocol
- **1** The tests assert exact Location header values for http URLs. Changing the scheme would alter the test semantics.: sq-s5332-test-res-location
- **1** The tests exercise trust proxy and IP parsing, including an IPv4-mapped IPv6 address. Changing the literals would alter what is tested.: sq-s1313-test-req-ip

## What went wrong

- 01:30 sq-s2871-test-app-router attempt 1 was rejected by the checks: checks failed; tests timed out: 1230 passing, 60 failing
- 01:59 sq-s2871-test-app-router-2 attempt 1 was rejected by the checks: checks failed; Tirion timed\_out (exit 143)
- 01:59 Tirion timed out on sq-s2871-test-app-router-2 attempt 1
- 02:34 sq-inputwithoutlabelcheck-examples-search-public-index attempt 1 was rejected by the checks: checks failed; tests timed out: 1230 passing, 60 failing
- 02:47 sq-s1848-test-view attempt 1 was rejected by the checks: checks failed; Tirion failed (exit 1)
- 02:47 Tirion failed on sq-s1848-test-view attempt 1 (exit 1)
- 03:18 sq-s7773-lib-utils attempt 1 was rejected by the checks: checks failed; tests timed out: 1230 passing, 60 failing
- 03:32 Chaos test: the crew killed its own process on purpose during sq-s7773-lib-response (step fix)
- 03:32 The process restarted after 4s down and picked up again at sq-s7773-lib-response (step fix)
- 03:32 sq-s7773-lib-response attempt 1 was rejected by the checks: checks failed; Tirion failed (exit 2)
- 03:32 Tirion failed on sq-s7773-lib-response attempt 1 (exit 2)
- 04:07 sq-s7773-examples-params-index attempt 1 was rejected by the checks: checks failed; tests timed out: 1230 passing, 60 failing
- 04:46 sq-s7773-examples-resource-index attempt 1 was rejected by the checks: checks failed; tests timed out: 1230 passing, 60 failing
- 05:25 sq-s5332-test-res-redirect attempt 1 was rejected by the checks: checks failed; tests timed out: 1229 passing, 61 failing
- 06:03 sq-s5332-test-res-redirect-2 attempt 1 was rejected by the checks: checks failed; tests timed out: 1230 passing, 60 failing
- 06:14 sq-s5332-test-res-redirect-3 attempt 1 was rejected by the checks: checks failed; Tirion failed (exit 1)
- 06:14 Tirion failed on sq-s5332-test-res-redirect-3 attempt 1 (exit 1)
- 06:52 sq-s5332-test-res-redirect-4 attempt 1 was rejected by the checks: checks failed; tests timed out: 1230 passing, 60 failing
- 07:15 sq-s6671-test-app-route attempt 1 was rejected by the checks: checks failed; Tirion failed (exit 1)
- 07:15 Tirion failed on sq-s6671-test-app-route attempt 1 (exit 1)
- 07:31 sq-s6671-test-app-router attempt 1 was rejected by the checks: checks failed; Tirion failed (exit 1)
- 07:31 Tirion failed on sq-s6671-test-app-router attempt 1 (exit 1)
- 07:47 sq-s7773-test-res-cookie attempt 1 was rejected by the checks: checks failed; Tirion failed (exit 1)
- 07:47 Tirion failed on sq-s7773-test-res-cookie attempt 1 (exit 1)

## Timeline

    2026-12-17 03:32:09  checker    sq-s7773-lib-response: checks failed: Tirion failed (exit 2)
    2026-12-17 03:32:09  system     sq-s7773-lib-response: rejected checks (checks failed), queued attempt 2
    2026-12-17 03:35:10  system     sq-s7773-examples-params-index: attempt 1 started on nightshift/sq-s7773-examples-params-index-a1
    2026-12-17 03:35:17  system     sq-s7773-examples-params-index: install finished
    2026-12-17 03:46:08  system     still working on sq-s7773-examples-params-index, step fix, 10m52s
    2026-12-17 03:57:08  system     still working on sq-s7773-examples-params-index, step check, 10m01s
    2026-12-17 04:07:08  checker    sq-s7773-examples-params-index: checks failed: tests timed out: 1230 passing, 60 failing
    2026-12-17 04:07:08  system     sq-s7773-examples-params-index: rejected checks (checks failed), queued attempt 2
    2026-12-17 04:10:13  system     sq-s7773-examples-resource-index: attempt 1 started on nightshift/sq-s7773-examples-resource-index-a1
    2026-12-17 04:10:17  system     sq-s7773-examples-resource-index: install finished
    2026-12-17 04:21:08  system     still working on sq-s7773-examples-resource-index, step fix, 10m52s
    2026-12-17 04:32:08  system     still working on sq-s7773-examples-resource-index, step check, 5m19s
    2026-12-17 04:43:08  system     still working on sq-s7773-examples-resource-index, step check, 16m19s
    2026-12-17 04:46:50  checker    sq-s7773-examples-resource-index: checks failed: tests timed out: 1230 passing, 60 failing
    2026-12-17 04:46:50  system     sq-s7773-examples-resource-index: rejected checks (checks failed), queued attempt 2
    2026-12-17 04:49:52  system     sq-s5332-test-res-redirect: attempt 1 started on nightshift/sq-s5332-test-res-redirect-a1
    2026-12-17 04:49:56  system     sq-s5332-test-res-redirect: install finished
    2026-12-17 05:00:08  system     still working on sq-s5332-test-res-redirect, step fix, 10m12s
    2026-12-17 05:11:08  system     still working on sq-s5332-test-res-redirect, step check, 6m01s
    2026-12-17 05:22:08  system     still working on sq-s5332-test-res-redirect, step check, 17m01s
    2026-12-17 05:25:08  checker    sq-s5332-test-res-redirect: checks failed: tests timed out: 1229 passing, 61 failing
    2026-12-17 05:25:08  system     sq-s5332-test-res-redirect: rejected checks (checks failed), queued attempt 2
    2026-12-17 05:28:10  system     sq-s5332-test-res-redirect-2: attempt 1 started on nightshift/sq-s5332-test-res-redirect-2-a1
    2026-12-17 05:28:15  system     sq-s5332-test-res-redirect-2: install finished
    2026-12-17 05:39:08  system     still working on sq-s5332-test-res-redirect-2, step fix, 10m54s
    2026-12-17 05:50:08  system     still working on sq-s5332-test-res-redirect-2, step check, 6m35s
    2026-12-17 06:01:08  system     still working on sq-s5332-test-res-redirect-2, step check, 17m35s
    2026-12-17 06:03:34  checker    sq-s5332-test-res-redirect-2: checks failed: tests timed out: 1230 passing, 60 failing
    2026-12-17 06:03:34  system     sq-s5332-test-res-redirect-2: rejected checks (checks failed), queued attempt 2
    2026-12-17 06:06:36  system     sq-s5332-test-res-redirect-3: attempt 1 started on nightshift/sq-s5332-test-res-redirect-3-a1
    2026-12-17 06:06:40  system     sq-s5332-test-res-redirect-3: install finished
    2026-12-17 06:14:32  fixer      sq-s5332-test-res-redirect-3: Tirion failed in 7m51s, 14 tool calls, $0.32
    2026-12-17 06:14:32  checker    sq-s5332-test-res-redirect-3: checks failed: Tirion failed (exit 1)
    2026-12-17 06:14:32  system     sq-s5332-test-res-redirect-3: rejected checks (checks failed), queued attempt 2
    2026-12-17 06:17:32  system     sq-s5332-test-res-redirect-4: attempt 1 started on nightshift/sq-s5332-test-res-redirect-4-a1
    2026-12-17 06:17:39  system     sq-s5332-test-res-redirect-4: install finished
    2026-12-17 06:28:08  system     still working on sq-s5332-test-res-redirect-4, step fix, 10m29s
    2026-12-17 06:39:08  system     still working on sq-s5332-test-res-redirect-4, step check, 7m03s
    2026-12-17 06:50:08  system     still working on sq-s5332-test-res-redirect-4, step check, 18m03s
    2026-12-17 06:52:05  checker    sq-s5332-test-res-redirect-4: checks failed: tests timed out: 1230 passing, 60 failing
    2026-12-17 06:52:05  system     sq-s5332-test-res-redirect-4: rejected checks (checks failed), queued attempt 2
    2026-12-17 06:55:08  system     sq-s6671-test-app-route: attempt 1 started on nightshift/sq-s6671-test-app-route-a1
    2026-12-17 06:55:12  system     sq-s6671-test-app-route: install finished
    2026-12-17 07:05:08  system     still working on sq-s6671-test-app-route, step fix, 9m56s
    2026-12-17 07:15:35  fixer      sq-s6671-test-app-route: Tirion failed in 20m23s, 4 tool calls, $0.16
    2026-12-17 07:15:35  checker    sq-s6671-test-app-route: checks failed: Tirion failed (exit 1)
    2026-12-17 07:15:35  system     sq-s6671-test-app-route: rejected checks (checks failed), queued attempt 2
    2026-12-17 07:18:36  system     sq-s6671-test-app-router: attempt 1 started on nightshift/sq-s6671-test-app-router-a1
    2026-12-17 07:18:43  system     sq-s6671-test-app-router: install finished
    2026-12-17 07:29:08  system     still working on sq-s6671-test-app-router, step fix, 10m25s
    2026-12-17 07:31:25  fixer      sq-s6671-test-app-router: Tirion failed in 12m42s, 14 tool calls, $0.34
    2026-12-17 07:31:25  checker    sq-s6671-test-app-router: checks failed: Tirion failed (exit 1)
    2026-12-17 07:31:25  system     sq-s6671-test-app-router: rejected checks (checks failed), queued attempt 2
    2026-12-17 07:34:27  system     sq-s7773-test-res-cookie: attempt 1 started on nightshift/sq-s7773-test-res-cookie-a1
    2026-12-17 07:34:32  system     sq-s7773-test-res-cookie: install finished
    2026-12-17 07:45:08  system     still working on sq-s7773-test-res-cookie, step fix, 10m36s
    2026-12-17 07:47:00  fixer      sq-s7773-test-res-cookie: Tirion failed in 12m28s, 13 tool calls, $0.27
    2026-12-17 07:47:00  checker    sq-s7773-test-res-cookie: checks failed: Tirion failed (exit 1)
    2026-12-17 07:47:00  system     sq-s7773-test-res-cookie: rejected checks (checks failed), queued attempt 2
    2026-12-17 07:50:00  system     shift over: shift time is up. Quality gate on main is OK
