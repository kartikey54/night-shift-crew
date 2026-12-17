import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, statusText, UsageError } from "../src/cli.ts";
import type { ShiftState } from "../src/shift.ts";
import { saveShift } from "../src/shift.ts";

const cli = new URL("../src/cli.ts", import.meta.url).pathname;

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test("parseArgs reads the command and --config", () => {
  assert.deepEqual(parseArgs(["start"]), { command: "start", configPath: "nightshift.config.json" });
  assert.deepEqual(parseArgs(["run"]), { command: "run", configPath: "nightshift.config.json" });
  assert.deepEqual(parseArgs(["--config", "x.json", "status"]), { command: "status", configPath: "x.json" });
  assert.throws(() => parseArgs(["fly"]), UsageError);
  assert.throws(() => parseArgs([]), UsageError);
  assert.throws(() => parseArgs(["start", "--config"]), UsageError);
});

test("an unknown command exits non-zero with usage", () => {
  const r = runCli(["fly"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: node src\/cli\.ts/);
});

test("a bad config exits non-zero with the problems", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ns-cli-"));
  await writeFile(join(dir, "c.json"), "{}");
  const r = runCli(["status", "--config", join(dir, "c.json")]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /target: must be an object/);
});

test("status prints the shift summary", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ns-cli-"));
  const example = JSON.parse(await readFile(new URL("../nightshift.config.example.json", import.meta.url), "utf8"));
  await writeFile(join(dir, "c.json"), JSON.stringify(example));
  const state = JSON.parse(await readFile(new URL("./fixtures/ledger.json", import.meta.url), "utf8")) as ShiftState;
  await saveShift(join(dir, "nightshift-state"), state);
  const r = runCli(["status", "--config", join(dir, "c.json")]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Shift shift-20261216-2300: finished/);
  assert.match(r.stdout, /Outcomes: merged 2, rejected_checks 1, needs_human 1/);
  assert.equal(statusText(undefined), "No shift yet.");
});

test("scan without SONAR_TOKEN exits with a clear message", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ns-cli-"));
  const example = JSON.parse(await readFile(new URL("../nightshift.config.example.json", import.meta.url), "utf8"));
  await writeFile(join(dir, "c.json"), JSON.stringify(example));
  const r = runCli(["scan", "--config", join(dir, "c.json")]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /SONAR_TOKEN is not set/);
});
