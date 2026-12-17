import { isRecord } from "./json.ts";

const MINUTE = 60_000;
const LIMITED = /\b(?:rate_limit_error|429)\b|rate[ -]limit(?:ed| exceeded)|cooling down/i;
const RETRY = /retry after\s+(?:(\d+)\s*m(?:in(?:utes?)?)?\s*)?(?:(\d+)\s*s(?:ec(?:onds?)?)?)?/gi;

function retryHint(text: string): number | undefined {
  const hints = [...text.matchAll(RETRY)].filter((m) => m[1] !== undefined || m[2] !== undefined);
  if (hints.length === 0) return undefined;
  return Math.min(30 * MINUTE, Math.max(1000, ...hints.map((m) => (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 1000)));
}

/** An aggregate is exhausted by rate limits only when every member was rate limited. */
export function rateLimitDelay(error: unknown): number | undefined {
  return classify(error, new Set());
}

function classify(error: unknown, seen: ReadonlySet<unknown>): number | undefined {
  const text = typeof error === "string" ? error : "";
  if (!isRecord(error)) return LIMITED.test(text) ? retryHint(text) ?? 5 * MINUTE : undefined;
  if (seen.has(error)) return undefined;
  const next = new Set([...seen, error]);
  if (Array.isArray(error.errors) && error.errors.length > 0) {
    const delays = error.errors.map((item) => classify(item, next));
    return delays.every((ms) => ms !== undefined) ? Math.max(...delays) : undefined;
  }
  const detail = [error.message, error.code, error.body].filter((s) => typeof s === "string").join(" ");
  const status = error.status ?? error.statusCode ?? error.httpStatus ?? (isRecord(error.response) ? error.response.status : undefined);
  const cause = classify(error.cause, next);
  if (status !== 429 && status !== "429" && !LIMITED.test(detail)) return cause;
  return retryHint(detail) ?? cause ?? 5 * MINUTE;
}

export type LimitedRole = "triage" | "reviewer" | "reporter" | "fixer";
export interface RateLimitPause {
  at: string;
  role: LimitedRole;
  waitMs: number;
  choreId?: string;
}

export type PauseForRateLimit = (role: LimitedRole, waitMs: number, choreId?: string) => Promise<void>;
