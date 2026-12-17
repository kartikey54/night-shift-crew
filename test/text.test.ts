import { test } from "node:test";
import assert from "node:assert/strict";
import { trimChar, trimTrailing } from "../src/text.ts";

test("trimTrailing removes only trailing copies of the char", () => {
  assert.equal(trimTrailing("https://host/v1///", "/"), "https://host/v1");
  assert.equal(trimTrailing("/a/b", "/"), "/a/b");
  assert.equal(trimTrailing("///", "/"), "");
  assert.equal(trimTrailing("", "/"), "");
});

test("trimChar removes leading and trailing copies of the char", () => {
  assert.equal(trimChar("--types-node--", "-"), "types-node");
  assert.equal(trimChar("a-b", "-"), "a-b");
  assert.equal(trimChar("----", "-"), "");
  assert.equal(trimChar("", "-"), "");
});

test("trimming a long run with a stopper at the end stays fast", () => {
  const long = `${"/".repeat(200_000)}x`;
  const started = Date.now();
  assert.equal(trimTrailing(long, "/"), long);
  assert.equal(trimChar(`${"-".repeat(200_000)}x`, "-"), "x");
  assert.ok(Date.now() - started < 1000);
});
