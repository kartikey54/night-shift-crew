import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { formatDuration, type LogEvent, type RunLog } from "./log.ts";
import { appendJsonLine } from "./store.ts";

export interface Activity {
  choreId: string;
  step: string;
  stepStartedAt: number;
}

export interface HeartbeatOptions {
  runDir: string;
  stateDir: string;
  log: RunLog;
  now: () => Date;
  eventEveryMs?: number;
  logEveryMs?: number;
}

export const HEARTBEAT_EVENT_MS = 60_000;
export const HEARTBEAT_LOG_MS = 10 * 60_000;

export function heartbeatPath(stateDir: string): string {
  return join(stateDir, "heartbeat");
}

/** The time of the last heartbeat: the timestamp in the file, else its modification time. */
export async function readLastHeartbeat(stateDir: string): Promise<Date | undefined> {
  const path = heartbeatPath(stateDir);
  try {
    const parsed = new Date((await readFile(path, "utf8")).trim());
    return Number.isNaN(parsed.getTime()) ? (await stat(path)).mtime : parsed;
  } catch {
    return undefined;
  }
}

/**
 * Proves the process is alive while long steps run: every minute a heartbeat event in events.jsonl and a
 * touch of `<stateDir>/heartbeat`, and every ten minutes on the same chore one human log line.
 */
export class Heartbeat {
  private readonly options: HeartbeatOptions;
  private activity: Activity | undefined;
  private lastLogAt = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(options: HeartbeatOptions) {
    this.options = options;
  }

  setActivity(choreId: string, step: string): void {
    const now = this.options.now().getTime();
    if (this.activity?.choreId !== choreId) this.lastLogAt = now;
    this.activity = { choreId, step, stepStartedAt: now };
  }

  clearActivity(): void {
    this.activity = undefined;
  }

  current(): Activity | undefined {
    return this.activity;
  }

  async beat(): Promise<void> {
    const now = this.options.now();
    await mkdir(this.options.stateDir, { recursive: true });
    await writeFile(heartbeatPath(this.options.stateDir), `${now.toISOString()}\n`);
    const activity = this.activity;
    const event: LogEvent = { ts: now.toISOString(), role: "system", event: "heartbeat", data: { step: activity?.step ?? "idle" } };
    if (activity === undefined) {
      await appendJsonLine(join(this.options.runDir, "events.jsonl"), event);
      return;
    }
    const elapsedMs = now.getTime() - activity.stepStartedAt;
    await appendJsonLine(join(this.options.runDir, "events.jsonl"), { ...event, chore: activity.choreId, data: { step: activity.step, elapsedMs } });
    if (now.getTime() - this.lastLogAt < (this.options.logEveryMs ?? HEARTBEAT_LOG_MS)) return;
    this.lastLogAt = now.getTime();
    await this.options.log.line("system", `still working on ${activity.choreId}, step ${activity.step}, ${formatDuration(elapsedMs)}`, { event: "heartbeat.log", chore: activity.choreId });
  }

  async start(): Promise<void> {
    await this.beat();
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => void this.beat().catch(() => undefined), this.options.eventEveryMs ?? HEARTBEAT_EVENT_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}
