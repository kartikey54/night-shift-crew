import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendJsonLine, readJson, writeJsonAtomic } from "../src/store.ts";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "ns-store-"));
}

test("writeJsonAtomic writes the value and leaves no tmp file", async () => {
  const dir = await tempDir();
  const path = join(dir, "a", "state.json");
  await writeJsonAtomic(path, { n: 1 });
  await writeJsonAtomic(path, { n: 2 });
  assert.deepEqual(await readJson(path), { n: 2 });
  assert.deepEqual(await readdir(join(dir, "a")), ["state.json"]);
});

test("readJson returns undefined for a missing file", async () => {
  assert.equal(await readJson(join(await tempDir(), "none.json")), undefined);
});

test("appendJsonLine appends one line per value", async () => {
  const path = join(await tempDir(), "x.jsonl");
  await appendJsonLine(path, { a: 1 });
  await appendJsonLine(path, { a: 2 });
  assert.equal(await readFile(path, "utf8"), '{"a":1}\n{"a":2}\n');
});
