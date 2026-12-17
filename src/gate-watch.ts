import { conditionText, type GateChore } from "./chores.ts";
import type { QueueItem, ShiftState } from "./shift.ts";
import { isScoutable, slug, type GateCondition, type GateStatus, type SonarClient } from "./sonar.ts";

/** One check of the quality gate on the base branch, recorded on every scan. */
export interface GateCheck {
  at: string;
  status: GateStatus;
  failing: GateCondition[];
}

const MAX_GATE_ISSUES = 30;
const GATE_RISK = "medium";

export function gateChoreId(branch: string, metric: string): string {
  return `gate-${slug(branch)}-${metric}`;
}

function isDuplicationMetric(metric: string): boolean {
  return metric.includes("duplicated");
}

export function gateRedLine(branch: string, failing: readonly GateCondition[]): string {
  return `quality gate on ${branch} is ERROR: ${failing.map(conditionText).join("; ") || "no failing condition reported"}`;
}

function sortedUnique(files: readonly string[]): string[] {
  return [...new Set(files)].sort((a, b) => a.localeCompare(b));
}

/** Fetches what the fix needs: the duplicated files and blocks for a duplication metric, else the new issues. */
async function buildGateChore(sonar: SonarClient, branch: string, condition: GateCondition): Promise<GateChore> {
  const id = gateChoreId(branch, condition.metric);
  if (isDuplicationMetric(condition.metric)) {
    const duplications = await sonar.newDuplications(branch);
    const files = duplications.flatMap((f) => [f.file, ...f.duplications.flat().map((b) => b.file)]);
    return { kind: "gate", id, branch, condition, duplications, issues: [], files: sortedUnique(files) };
  }
  const issues = (await sonar.openIssues(branch, true)).filter(isScoutable).slice(0, MAX_GATE_ISSUES);
  return { kind: "gate", id, branch, condition, duplications: [], issues, files: sortedUnique(issues.map((i) => i.file)) };
}

/** Gate chores for the failing conditions this shift has not seen yet. */
export async function newGateChores(sonar: SonarClient, branch: string, failing: readonly GateCondition[], known: readonly string[]): Promise<GateChore[]> {
  const chores: GateChore[] = [];
  for (const condition of failing) {
    if (!known.includes(gateChoreId(branch, condition.metric))) chores.push(await buildGateChore(sonar, branch, condition));
  }
  return chores;
}

/**
 * Puts gate chores at the front of the queue, once per id per shift, with no triage call.
 * A chore with no file to name is recorded as skipped. Returns how many were queued.
 */
export function queueGateChores(state: ShiftState, chores: readonly GateChore[]): number {
  const items: QueueItem[] = [];
  for (const chore of chores) {
    if (state.known.includes(chore.id)) continue;
    state.known.push(chore.id);
    const reason = `quality gate on ${chore.branch} failed on ${conditionText(chore.condition)}`;
    if (chore.files.length === 0) {
      state.skipped.push({ id: chore.id, decision: "skip", risk: GATE_RISK, reason: "SonarQube named no file for the failing gate condition" });
      continue;
    }
    items.push({ choreId: chore.id, attempt: 1, chore, triage: { id: chore.id, decision: "fix", risk: GATE_RISK, reason } });
  }
  state.queue.unshift(...items);
  return items.length;
}
