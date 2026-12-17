import { test } from "node:test";
import assert from "node:assert/strict";
import { runProcess, runShell, tail } from "../src/proc.ts";

test("runProcess captures output and exit code", async () => {
  const r = await runProcess(process.execPath, ["-e", "console.log('hi'); process.exit(3)"], { cwd: process.cwd() });
  assert.equal(r.code, 3);
  assert.equal(r.stdout.trim(), "hi");
  assert.equal(r.timedOut, false);
});

test("runProcess reports a missing program", async () => {
  const r = await runProcess("definitely-not-a-program-ns", [], { cwd: process.cwd() });
  assert.equal(r.code, 127);
});

test("runProcess times out", async () => {
  const r = await runProcess(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { cwd: process.cwd(), timeoutMs: 200 });
  assert.equal(r.timedOut, true);
});

test("runShell runs a command line", async () => {
  const r = await runShell(runProcess, "echo a && echo b", { cwd: process.cwd() });
  assert.equal(r.stdout, "a\nb\n");
});

test("tail keeps the last lines", () => {
  assert.equal(tail("1\n2\n3\n4\n", 2), "3\n4");
  assert.equal(tail("1\n2 \t\r\n\n", 2), "1\n2");
  assert.equal(tail("   "), "");
});
