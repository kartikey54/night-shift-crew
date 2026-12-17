import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchName, createGit, parseNumstat } from "../src/git.ts";
import { fakeProc } from "./helpers/fake-proc.ts";

test("parseNumstat joins line counts with add, modify and delete status, binary counts 0", () => {
  const rows = parseNumstat("3\t1\tlib/a.js\n0\t9\ttest/b.js\n-\t-\timg.png\n", "M\tlib/a.js\nD\ttest/b.js\nA\timg.png\n");
  assert.deepEqual(rows, [
    { file: "lib/a.js", added: 3, removed: 1, status: "M" },
    { file: "test/b.js", added: 0, removed: 9, status: "D" },
    { file: "img.png", added: 0, removed: 0, status: "A" },
  ]);
});

test("ensureWorktree creates a branch from the base and reuses an existing worktree", async () => {
  const root = await mkdtemp(join(tmpdir(), "ns-git-"));
  const { run, calls } = fakeProc((c) => (c.args[0] === "rev-parse" ? { code: 1 } : undefined));
  const git = createGit("/repo", "main", root, run);
  const wt = await git.ensureWorktree("sq-s1-lib-a", 1);
  assert.deepEqual(wt, { path: join(root, "sq-s1-lib-a-a1"), branch: branchName("sq-s1-lib-a", 1) });
  assert.deepEqual(calls.map((c) => c.args.join(" ")), [
    "fetch origin main",
    "worktree prune",
    "rev-parse --verify --quiet refs/heads/nightshift/sq-s1-lib-a-a1",
    `worktree add -b nightshift/sq-s1-lib-a-a1 ${wt.path} origin/main`,
  ]);
  await mkdir(join(wt.path, ".git"), { recursive: true });
  calls.length = 0;
  await git.ensureWorktree("sq-s1-lib-a", 1);
  assert.equal(calls.length, 0);
});

test("addBaseWorktree replaces any leftover with a fresh detached base worktree, and removeWorktree deletes it", async () => {
  const root = await mkdtemp(join(tmpdir(), "ns-git-"));
  const leftover = join(root, "baseline");
  await mkdir(join(leftover, "node_modules"), { recursive: true });
  const { run, calls } = fakeProc();
  const git = createGit("/repo", "main", root, run);
  assert.equal(await git.addBaseWorktree("baseline"), leftover);
  assert.ok(!existsSync(leftover), "the leftover folder is gone before the worktree is added");
  assert.deepEqual(calls.map((c) => c.args.join(" ")), [
    "fetch origin main",
    `worktree remove --force ${leftover}`,
    "worktree prune",
    `worktree add --detach ${leftover} origin/main`,
  ]);
  calls.length = 0;
  await git.removeWorktree(leftover);
  assert.deepEqual(calls.map((c) => c.args.join(" ")), [`worktree remove --force ${leftover}`, "worktree prune"]);
});

test("commitAll does not commit when nothing is staged", async () => {
  const { run, calls } = fakeProc((c) => (c.args[0] === "rev-parse" ? { stdout: "abc\n" } : undefined));
  const sha = await createGit("/repo", "main", "/wt", run).commitAll("/wt/x", "msg");
  assert.equal(sha, "abc");
  assert.ok(!calls.some((c) => c.args[0] === "commit"));
});

test("remoteSha reads ls-remote and a failing git call throws a masked error", async () => {
  const { run } = fakeProc((c) =>
    c.args[0] === "ls-remote" ? { stdout: "deadbeef\trefs/heads/b\n" } : { code: 1, stderr: "fatal: https://u:ghp_ABCDEFGHIJKLMN@github.com" },
  );
  const git = createGit("/repo", "main", "/wt", run);
  assert.equal(await git.remoteSha("b"), "deadbeef");
  await assert.rejects(git.push("/wt/x", "b"), (e: Error) => !e.message.includes("ghp_ABCDEFGHIJKLMN"));
});
