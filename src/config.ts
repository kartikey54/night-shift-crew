import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export type Risk = "low" | "medium" | "high";
export const RISKS: readonly Risk[] = ["low", "medium", "high"];

export interface TargetConfig {
  repoDir: string;
  githubRepo: string;
  baseBranch: string;
  install: string;
  test: string;
  lint: string;
}

export interface SonarConfig {
  url: string;
  organization: string;
  projectKey: string;
}

export interface ModelsConfig {
  triage: string;
  reviewer: string;
  reporter: string;
}

export type PermissionMode = "fail-on-ask" | "allow-and-record" | "auto-approve-ask";
export const PERMISSION_MODES: readonly PermissionMode[] = ["fail-on-ask", "allow-and-record", "auto-approve-ask"];

export interface TirionConfig {
  command: string;
  mode: string;
  access: string;
  timeoutMinutes: number;
  permissionMode: PermissionMode;
}

export interface ShiftConfig {
  hours: number;
  maxChores: number;
  maxAttempts: number;
  pauseBetweenChoresSeconds: number;
  rescanMinutes: number;
  gateTimeoutMinutes: number;
  maxChangedLines: number;
  issuesPerChore: number;
  autoMergeRisk: Risk;
  maxDependencyChores: number;
  /** Minutes after the shift start at which to SIGKILL the process once, to prove resume works. Null turns it off. */
  chaosKillAfterMinutes: number | null;
}

export interface Config {
  target: TargetConfig;
  sonar: SonarConfig;
  models: ModelsConfig;
  tirion: TirionConfig;
  shift: ShiftConfig;
  runsDir: string;
  stateDir: string;
  configDir: string;
}

export class ConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`Invalid config:\n- ${problems.join("\n- ")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class Reader {
  readonly problems: string[] = [];

  section(root: Obj, key: string): Obj {
    const value = root[key];
    if (isObj(value)) return value;
    this.problems.push(`${key}: must be an object`);
    return {};
  }

  text(obj: Obj, path: string, key: string, pattern?: RegExp, hint?: string): string {
    const value = obj[key];
    if (typeof value !== "string" || value.trim() === "") {
      this.problems.push(`${path}.${key}: must be a non-empty string`);
      return "";
    }
    if (pattern && !pattern.test(value)) this.problems.push(`${path}.${key}: ${hint ?? "has a bad format"} (got "${value}")`);
    return value;
  }

  numOrNull(obj: Obj, path: string, key: string): number | null {
    return obj[key] === undefined || obj[key] === null ? null : this.num(obj, path, key, false);
  }

  numOr(obj: Obj, path: string, key: string, fallback: number): number {
    return obj[key] === undefined ? fallback : this.num(obj, path, key);
  }

  num(obj: Obj, path: string, key: string, integer = true): number {
    const value = obj[key];
    const ok = typeof value === "number" && Number.isFinite(value) && value > 0 && (!integer || Number.isInteger(value));
    if (!ok) this.problems.push(`${path}.${key}: must be a positive ${integer ? "integer" : "number"}`);
    return ok ? value : 0;
  }

  oneOf<T extends string>(obj: Obj, path: string, key: string, allowed: readonly T[], fallback?: T): T {
    const value = obj[key];
    if (value === undefined && fallback !== undefined) return fallback;
    if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
    this.problems.push(`${path}.${key}: must be one of ${allowed.join(", ")}`);
    return fallback ?? (allowed[0] as T);
  }
}

const MODEL = /^[a-z0-9-]+:\S+$/;
const MODEL_HINT = "must be a vendor:model string like anthropic:claude-sonnet-5-5";

function readTarget(r: Reader, root: Obj, configDir: string): TargetConfig {
  const t = r.section(root, "target");
  return {
    repoDir: resolve(configDir, r.text(t, "target", "repoDir")),
    githubRepo: r.text(t, "target", "githubRepo", /^[\w.-]+\/[\w.-]+$/, "must look like owner/name"),
    baseBranch: r.text(t, "target", "baseBranch"),
    install: r.text(t, "target", "install"),
    test: r.text(t, "target", "test"),
    lint: r.text(t, "target", "lint", /\{files\}/, "must contain {files}"),
  };
}

function readSonar(r: Reader, root: Obj): SonarConfig {
  const s = r.section(root, "sonar");
  return {
    url: r.text(s, "sonar", "url", /^https?:\/\/\S+$/, "must be an http(s) URL").replace(/\/+$/, ""),
    organization: r.text(s, "sonar", "organization"),
    projectKey: r.text(s, "sonar", "projectKey"),
  };
}

function readModels(r: Reader, root: Obj): ModelsConfig {
  const m = r.section(root, "models");
  return {
    triage: r.text(m, "models", "triage", MODEL, MODEL_HINT),
    reviewer: r.text(m, "models", "reviewer", MODEL, MODEL_HINT),
    reporter: r.text(m, "models", "reporter", MODEL, MODEL_HINT),
  };
}

function readTirion(r: Reader, root: Obj): TirionConfig {
  const t = r.section(root, "tirion");
  return {
    command: r.text(t, "tirion", "command"),
    mode: r.text(t, "tirion", "mode"),
    access: r.text(t, "tirion", "access"),
    timeoutMinutes: r.num(t, "tirion", "timeoutMinutes", false),
    permissionMode: r.oneOf(t, "tirion", "permissionMode", PERMISSION_MODES, "auto-approve-ask"),
  };
}

function readShift(r: Reader, root: Obj): ShiftConfig {
  const s = r.section(root, "shift");
  return {
    hours: r.num(s, "shift", "hours", false),
    maxChores: r.num(s, "shift", "maxChores"),
    maxAttempts: r.num(s, "shift", "maxAttempts"),
    pauseBetweenChoresSeconds: r.num(s, "shift", "pauseBetweenChoresSeconds", false),
    rescanMinutes: r.num(s, "shift", "rescanMinutes", false),
    gateTimeoutMinutes: r.num(s, "shift", "gateTimeoutMinutes", false),
    maxChangedLines: r.num(s, "shift", "maxChangedLines"),
    issuesPerChore: r.num(s, "shift", "issuesPerChore"),
    autoMergeRisk: r.oneOf(s, "shift", "autoMergeRisk", RISKS),
    maxDependencyChores: r.numOr(s, "shift", "maxDependencyChores", 12),
    chaosKillAfterMinutes: r.numOrNull(s, "shift", "chaosKillAfterMinutes"),
  };
}

export function validateConfig(raw: unknown, configDir: string): Config {
  const r = new Reader();
  const root = isObj(raw) ? raw : {};
  if (!isObj(raw)) r.problems.push("config: must be a JSON object");
  const config: Config = {
    target: readTarget(r, root, configDir),
    sonar: readSonar(r, root),
    models: readModels(r, root),
    tirion: readTirion(r, root),
    shift: readShift(r, root),
    runsDir: resolve(configDir, r.text(root, "config", "runsDir")),
    stateDir: resolve(configDir, r.text(root, "config", "stateDir")),
    configDir,
  };
  if (r.problems.length > 0) throw new ConfigError(r.problems);
  return config;
}

export async function loadConfig(path: string): Promise<Config> {
  const full = resolve(path);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(full, "utf8"));
  } catch (error) {
    throw new ConfigError([`${full}: cannot read JSON (${(error as Error).message})`]);
  }
  return validateConfig(raw, dirname(full));
}
