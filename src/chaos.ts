/** Steps during which a chaos kill may land: Tirion at work, or waiting for the SonarQube gate. */
export const CHAOS_STEPS: ReadonlySet<string> = new Set(["fix", "gate"]);

export interface ChaosRecord {
  at: string;
  choreId: string;
  step: string;
}

export interface ChaosFacts {
  killAfterMinutes: number | null;
  shiftStartedAt: string;
  now: Date;
  alreadyKilled: boolean;
  step: string | undefined;
}

/** True when this is the moment for the one chaos kill of the shift. */
export function chaosDue(f: ChaosFacts): boolean {
  if (f.killAfterMinutes === null || f.alreadyKilled) return false;
  if (f.step === undefined || !CHAOS_STEPS.has(f.step)) return false;
  return f.now.getTime() - Date.parse(f.shiftStartedAt) >= f.killAfterMinutes * 60_000;
}

export const CHAOS_MESSAGE = "chaos: killing this process on purpose (SIGKILL) to test resume";

export function killSelf(): void {
  process.kill(process.pid, "SIGKILL");
}
