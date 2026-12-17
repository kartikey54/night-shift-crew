import { test } from "node:test";
import assert from "node:assert/strict";
import { assertArgsLocked, assertRepo, createGitHub, RepoLockError } from "../src/github.ts";
import { fakeProc } from "./helpers/fake-proc.ts";

const REPO = "kartikey54/nightshift-express";

test("assertRepo refuses another repo", () => {
  assert.doesNotThrow(() => assertRepo(REPO, "Kartikey54/NightShift-Express"));
  assert.throws(() => assertRepo(REPO, "expressjs/express"), RepoLockError);
  assert.throws(() => assertArgsLocked(REPO, ["pr", "view", "https://github.com/expressjs/express/pull/1"]), RepoLockError);
  assert.throws(() => assertArgsLocked(REPO, ["pr", "list", "-R", "other/repo"]), RepoLockError);
});

test("every gh call is pinned with --repo to the locked repo", async () => {
  const { run, calls } = fakeProc((c) => (c.args[1] === "view" ? { stdout: JSON.stringify({ number: 4, state: "OPEN" }) } : undefined));
  const gh = createGitHub(REPO, "main", "/repo", run);
  await gh.label(4, "needs-human");
  await gh.squashMerge(4);
  assert.ok(calls.length >= 3);
  for (const call of calls) assert.deepEqual(call.args.slice(-2), ["--repo", REPO]);
  assert.ok(calls.some((c) => c.args.join(" ").startsWith("pr merge 4 --squash --delete-branch")));
});

test("ensurePr reuses an open PR for the branch", async () => {
  const existing = { number: 7, url: `https://github.com/${REPO}/pull/7`, state: "OPEN", headRefName: "b" };
  const { run, calls } = fakeProc(() => ({ stdout: JSON.stringify([existing]) }));
  const pr = await createGitHub(REPO, "main", "/repo", run).ensurePr({ branch: "b", title: "t", body: "x" });
  assert.equal(pr.number, 7);
  assert.ok(!calls.some((c) => c.args[1] === "create"));
});

test("ensurePr creates a PR with the body on stdin when none exists", async () => {
  const url = `https://github.com/${REPO}/pull/9`;
  const { run, calls } = fakeProc((c) => {
    if (c.args[1] === "list") return { stdout: "[]" };
    if (c.args[1] === "create") return { stdout: `${url}\n` };
    return { stdout: JSON.stringify({ number: 9, url, state: "OPEN", headRefName: "b" }) };
  });
  const pr = await createGitHub(REPO, "main", "/repo", run).ensurePr({ branch: "b", title: "t", body: "the body" });
  assert.equal(pr.number, 9);
  assert.equal(calls.find((c) => c.args[1] === "create")?.input, "the body");
});

test("squashMerge treats an already merged PR as success", async () => {
  const { run, calls } = fakeProc(() => ({ stdout: JSON.stringify({ number: 4, state: "MERGED" }) }));
  assert.equal(await createGitHub(REPO, "main", "/repo", run).squashMerge(4), "already_merged");
  assert.ok(!calls.some((c) => c.args[1] === "merge"));
});
