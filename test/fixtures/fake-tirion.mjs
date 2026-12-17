#!/usr/bin/env node
// Stands in for the tirion CLI in tests. Replays the recorded stream, pads it past 64 KB, and reports
// its env var names and arguments in a text event so the test can check the sandbox allowlist.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const sample = readFileSync(new URL("./tirion-sample.jsonl", import.meta.url), "utf8");
const lines = sample.trim().split("\n");
const header = lines[0];
const rest = lines.slice(1);
const padding = JSON.stringify({ type: "reasoning_delta", data: "x".repeat(1000) });
const info = JSON.stringify({ type: "fake_info", data: { env: Object.keys(process.env).sort((a, b) => a.localeCompare(b)), args: process.argv.slice(2) } });
// The sandbox passes no test env vars, so behaviour switches come from marker files in the worktree (-C).
const worktree = process.argv[process.argv.indexOf("-C") + 1] ?? ".";
appendFileSync(join(worktree, ".fake-tirion-runs"), `${process.argv.slice(2).join(" ")}\n`);
if (existsSync(join(worktree, ".no-session")) && process.argv.includes("--resume-existing")) {
  process.stderr.write("no such session\n");
  process.exit(2);
}
process.stdout.write(`${header}\n${info}\n`);
for (let i = 0; i < 80; i += 1) process.stdout.write(`${padding}\n`);
process.stdout.write(`${rest.join("\n")}\n`);
