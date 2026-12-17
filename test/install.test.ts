import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureInstalled } from "../src/install.ts";
import { fakeProc } from "./helpers/fake-proc.ts";

const COMMAND = "npm install --no-audit --no-fund --no-package-lock --silent";

async function worktree(): Promise<{ wt: string; work: string }> {
  const dir = await mkdtemp(join(tmpdir(), "ns-install-"));
  const wt = join(dir, "wt");
  await mkdir(wt);
  await writeFile(join(wt, "package.json"), '{"dependencies":{"a":"^1.0.0"}}');
  return { wt, work: join(dir, "work") };
}

test("ensureInstalled installs once, then skips while node_modules exists and package.json is unchanged", async () => {
  const { wt, work } = await worktree();
  const { run, calls } = fakeProc();
  const first = await ensureInstalled({ worktree: wt, workDir: work, command: COMMAND, run });
  assert.deepEqual([first.ran, first.ok], [true, true]);
  assert.deepEqual(calls.map((c) => [c.args[1], c.cwd]), [[COMMAND, wt]]);
  const noModules = await ensureInstalled({ worktree: wt, workDir: work, command: COMMAND, run });
  assert.equal(noModules.ran, true, "node_modules is missing, so it installs again");
  await mkdir(join(wt, "node_modules"));
  const skipped = await ensureInstalled({ worktree: wt, workDir: work, command: COMMAND, run });
  assert.deepEqual([skipped.ran, skipped.summary], [false, "install skipped: node_modules is current"]);
  await writeFile(join(wt, "package.json"), '{"dependencies":{"a":"^2.0.0"}}');
  const changed = await ensureInstalled({ worktree: wt, workDir: work, command: COMMAND, run });
  assert.equal(changed.ran, true, "package.json changed, so it reinstalls");
  assert.equal(calls.length, 3);
});

test("ensureInstalled reports a failed install and writes no stamp", async () => {
  const { wt, work } = await worktree();
  await mkdir(join(wt, "node_modules"));
  const { run, calls } = fakeProc(() => ({ code: 1, stderr: "npm ERR! network" }));
  const failed = await ensureInstalled({ worktree: wt, workDir: work, command: COMMAND, run });
  assert.deepEqual([failed.ok, failed.summary], [false, "install failed (exit 1)"]);
  assert.match(failed.tail, /npm ERR! network/);
  await ensureInstalled({ worktree: wt, workDir: work, command: COMMAND, run });
  assert.equal(calls.length, 2);
});
