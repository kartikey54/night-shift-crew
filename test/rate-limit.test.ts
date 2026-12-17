import { test } from "node:test";
import assert from "node:assert/strict";
import { rateLimitDelay } from "../src/rate-limit.ts";

test("rate limit delay recognizes structured and text failures, with defaults and a cap", () => {
  assert.equal(rateLimitDelay('HTTP 429 rate_limit_error (retry after 25m7s)'), 1_507_000);
  assert.equal(rateLimitDelay('cooling down (retry after 45m 9s)'), 1_800_000);
  assert.equal(rateLimitDelay('rate_limit_error: retry after 7s'), 7000);
  assert.equal(rateLimitDelay({ status: 429 }), 300_000);
  assert.equal(rateLimitDelay(new Error('wrapped', { cause: new Error('HTTP 429') })), 300_000);
  assert.equal(rateLimitDelay('HTTP 500: wait'), undefined);
});

test("only an entirely rate-limited chain warrants waiting", () => {
  const limited = new Error('429 retry after 20s');
  assert.equal(rateLimitDelay(new AggregateError([limited, 'cooling down retry after 40s'])), 40_000);
  assert.equal(rateLimitDelay(new AggregateError([limited, '503 service unavailable'])), undefined);
});
