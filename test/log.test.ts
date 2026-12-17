import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunLog, formatDuration, formatLine, maskSecrets } from "../src/log.ts";

test("formatLine pads the role to 10 characters", () => {
  const line = formatLine(new Date(2026, 11, 17, 2, 41, 7), "fixer", "hello");
  assert.equal(line, "2026-12-17 02:41:07  fixer      hello");
});

test("formatDuration", () => {
  assert.equal(formatDuration(192_000), "3m12s");
  assert.equal(formatDuration(9_000), "9s");
  assert.equal(formatDuration(3_900_000), "1h05m");
});

test("maskSecrets hides known secrets, GitHub tokens, URL credentials and bearer tokens", () => {
  const text = "t=abc123secret ghp_ABCDEFGHIJKLMNOP https://x-access-token:zzz@github.com/a Bearer qwerty.123";
  const masked = maskSecrets(text, ["abc123secret"]);
  assert.equal(masked, "t=*** *** https://***github.com/a Bearer ***");
});

test("createRunLog writes the text log and events.jsonl without secrets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ns-log-"));
  const log = createRunLog(dir, { echo: false, now: () => new Date(2026, 11, 17, 2, 41, 7), secrets: ["s3cr3tvalue"] });
  await log.line("fixer", "used s3cr3tvalue", { event: "tirion.finished", chore: "c1", data: { token: "s3cr3tvalue" } });
  const text = await readFile(join(dir, "night-shift.log"), "utf8");
  assert.equal(text, "2026-12-17 02:41:07  fixer      used ***\n");
  const event = JSON.parse(await readFile(join(dir, "events.jsonl"), "utf8"));
  assert.equal(event.role, "fixer");
  assert.equal(event.event, "tirion.finished");
  assert.equal(event.chore, "c1");
  assert.equal(event.data.token, "***");
  assert.ok(!JSON.stringify(event).includes("s3cr3tvalue"));
});
