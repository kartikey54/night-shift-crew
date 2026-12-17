import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { appendJsonLine } from "./store.ts";

export type Role =
  | "system"
  | "scout"
  | "triage"
  | "fixer"
  | "checker"
  | "gatekeeper"
  | "sonarqube"
  | "reviewer"
  | "merger"
  | "reporter";

export interface LogEvent {
  ts: string;
  role: Role;
  event: string;
  chore?: string;
  data?: Record<string, unknown>;
}

export interface LogDetails {
  event?: string;
  chore?: string;
  data?: Record<string, unknown>;
}

export interface RunLog {
  line(role: Role, message: string, details?: LogDetails): Promise<void>;
}

export interface RunLogOptions {
  echo?: boolean;
  now?: () => Date;
  secrets?: readonly string[];
}

const SECRET_ENV_NAMES = ["SONAR_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "ANTHROPIC_API_KEY", "CLIPROXY_API_KEY"];

const TOKEN_PATTERNS: readonly RegExp[] = [
  /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{10,}\b/g,
  /\bsk-[A-Za-z0-9_-]{10,}\b/g,
  /(\/\/)[^/\s:@]+:[^/\s@]+@/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi,
];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatTimestamp(ts: Date): string {
  const date = `${ts.getFullYear()}-${pad2(ts.getMonth() + 1)}-${pad2(ts.getDate())}`;
  return `${date} ${pad2(ts.getHours())}:${pad2(ts.getMinutes())}:${pad2(ts.getSeconds())}`;
}

export function formatLine(ts: Date, role: Role, message: string): string {
  return `${formatTimestamp(ts)}  ${role.padEnd(10)} ${message}`;
}

export function envSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  return SECRET_ENV_NAMES.map((name) => env[name]).filter((v): v is string => typeof v === "string" && v.length >= 6);
}

function maskPattern(text: string, pattern: RegExp): string {
  return text.replace(pattern, (_match: string, prefix?: string) => {
    const keep = typeof prefix === "string" && (prefix === "//" || /^Bearer/i.test(prefix)) ? prefix : "";
    return `${keep}***`;
  });
}

export function maskSecrets(text: string, secrets: readonly string[] = envSecrets()): string {
  let masked = text;
  for (const secret of secrets) {
    if (secret.length > 0) masked = masked.split(secret).join("***");
  }
  for (const pattern of TOKEN_PATTERNS) masked = maskPattern(masked, pattern);
  return masked;
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h${pad2(minutes)}m`;
  if (minutes > 0) return `${minutes}m${pad2(seconds)}s`;
  return `${seconds}s`;
}

function maskData(data: Record<string, unknown> | undefined, secrets: readonly string[]): Record<string, unknown> | undefined {
  if (data === undefined) return undefined;
  return JSON.parse(maskSecrets(JSON.stringify(data), secrets)) as Record<string, unknown>;
}

export function createRunLog(runDir: string, options: RunLogOptions = {}): RunLog {
  const now = options.now ?? (() => new Date());
  const secrets = options.secrets ?? envSecrets();
  const textPath = join(runDir, "night-shift.log");
  const eventsPath = join(runDir, "events.jsonl");
  return {
    async line(role, message, details = {}) {
      const ts = now();
      const text = formatLine(ts, role, maskSecrets(message, secrets));
      await mkdir(runDir, { recursive: true });
      await appendFile(textPath, `${text}\n`);
      const event: LogEvent = { ts: ts.toISOString(), role, event: details.event ?? "message" };
      if (details.chore !== undefined) event.chore = details.chore;
      const data = maskData({ message, ...details.data }, secrets);
      if (data !== undefined) event.data = data;
      await appendJsonLine(eventsPath, event);
      if (options.echo !== false) process.stdout.write(`${text}\n`);
    },
  };
}
