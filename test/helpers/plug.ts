import type { ChoreInput } from "../../src/chore-workflow.ts";
import type { FakeWorld } from "./fake-deps.ts";
import { sampleChore } from "./fixtures.ts";

export function plugInput(): ChoreInput {
  const chore = sampleChore();
  return { choreId: chore.id, attempt: 1, chore, triageRisk: "low" };
}

/** Records each run of the prepare step in a file, so runs are counted across processes. */
export function countPrepare(world: FakeWorld, path: string, append: (path: string, data: string) => void): void {
  const original = world.deps.git.ensureWorktree;
  world.deps.git.ensureWorktree = async (id, attempt) => {
    append(path, `${process.pid}\n`);
    return original(id, attempt);
  };
}
