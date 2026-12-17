import { test } from "node:test";
import assert from "node:assert/strict";
import { chaosDue, type ChaosFacts } from "../src/chaos.ts";

const START = "2026-12-16T23:00:00.000Z";
const at = (minutes: number) => new Date(Date.parse(START) + minutes * 60_000);

test("chaosDue table", () => {
  const base: ChaosFacts = { killAfterMinutes: 90, shiftStartedAt: START, now: at(90), alreadyKilled: false, step: "fix" };
  const cases: [Partial<ChaosFacts>, boolean][] = [
    [{}, true],
    [{ step: "gate" }, true],
    [{ now: at(200) }, true],
    [{ now: at(89.9) }, false],
    [{ killAfterMinutes: null }, false],
    [{ alreadyKilled: true }, false],
    [{ step: "check" }, false],
    [{ step: "prepare" }, false],
    [{ step: undefined }, false],
  ];
  for (const [change, due] of cases) assert.equal(chaosDue({ ...base, ...change }), due, JSON.stringify(change));
});
