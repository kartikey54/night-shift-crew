import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Bump, DependencyChore, DependencySection } from "./chores.ts";
import { isRecord } from "./json.ts";
import { runProcess, type ProcRunner } from "./proc.ts";
import { trimChar } from "./text.ts";

export interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const SECTIONS: readonly DependencySection[] = ["dependencies", "devDependencies"];

export function versionOfRange(range: string): string {
  return range.trim().replace(/^[\^~>=<v\s]+/, "");
}

export function rangePrefix(range: string): string {
  return /^[\^~]/.exec(range.trim())?.[0] ?? "";
}

/** The new package.json range in the style the file already uses: `^4.17.1` to `^5.1.0`. */
export function targetRange(range: string, latest: string): string {
  return `${rangePrefix(range)}${latest}`;
}

function parts(version: string): number[] {
  return versionOfRange(version)
    .split(/[.+-]/)
    .slice(0, 3)
    .map((p) => Number.parseInt(p, 10) || 0);
}

export function bumpOf(current: string, latest: string): Bump {
  const [cMajor = 0, cMinor = 0] = parts(current);
  const [lMajor = 0, lMinor = 0] = parts(latest);
  if (lMajor !== cMajor) return "major";
  if (lMinor !== cMinor) return "minor";
  return "patch";
}

export function dependencyChoreId(name: string, latest: string): string {
  const safeName = trimChar(name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), "-");
  return `dep-${safeName}-${latest.replace(/[^0-9A-Za-z.-]/g, "-")}`;
}

function sectionOf(pkg: PackageJson, name: string): { section: DependencySection; range: string } | undefined {
  for (const section of SECTIONS) {
    const range = pkg[section]?.[name];
    if (typeof range === "string") return { section, range };
  }
  return undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function toChore(name: string, raw: unknown, pkg: PackageJson): DependencyChore | undefined {
  const entry = Array.isArray(raw) ? raw[0] : raw;
  const place = sectionOf(pkg, name);
  const latest = isRecord(entry) ? str(entry.latest) : undefined;
  if (!isRecord(entry) || place === undefined || latest === undefined) return undefined;
  const current = str(entry.current) ?? versionOfRange(place.range);
  const wanted = str(entry.wanted) ?? current;
  return { kind: "dependency", id: dependencyChoreId(name, latest), name, current, wanted, latest, bump: bumpOf(current, latest), section: place.section, range: place.range };
}

/** Turns `npm outdated --json` output into one chore per direct dependency, sorted by name. */
export function parseOutdated(outdated: unknown, pkg: PackageJson): DependencyChore[] {
  if (!isRecord(outdated)) return [];
  return Object.keys(outdated)
    .sort((a, b) => a.localeCompare(b))
    .map((name) => toChore(name, outdated[name], pkg))
    .filter((c): c is DependencyChore => c !== undefined);
}

export class OutdatedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutdatedError";
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text.trim() === "" ? "{}" : text);
  } catch {
    throw new OutdatedError("npm outdated printed no JSON");
  }
}

/** Runs `npm outdated --json` in the base checkout. Exit code 1 only means something is outdated. */
export async function scoutDependencies(repoDir: string, run: ProcRunner = runProcess): Promise<DependencyChore[]> {
  const result = await run("npm", ["outdated", "--json"], { cwd: repoDir, timeoutMs: 5 * 60_000 });
  if (result.code !== 0 && result.code !== 1) throw new OutdatedError(`npm outdated failed (exit ${result.code}): ${result.stderr.trim().slice(0, 300)}`);
  const pkg = JSON.parse(await readFile(join(repoDir, "package.json"), "utf8")) as PackageJson;
  return parseOutdated(parseJson(result.stdout), pkg);
}
