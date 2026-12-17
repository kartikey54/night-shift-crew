import { readFileSync } from "node:fs";
import { validateConfig, type Config } from "../../src/config.ts";
import type { Chore, SonarIssue } from "../../src/sonar.ts";

const examplePath = new URL("../../nightshift.config.example.json", import.meta.url);

/** The example config, with paths resolved under `dir` (default /cfg). */
export function sampleConfig(dir = "/cfg"): Config {
  return validateConfig(JSON.parse(readFileSync(examplePath, "utf8")), dir);
}

export function sampleIssue(key: string, line: number, extra: Partial<SonarIssue> = {}): SonarIssue {
  return {
    key,
    rule: "javascript:S3504",
    severity: "MAJOR",
    type: "CODE_SMELL",
    message: "Unexpected var",
    component: "proj:lib/router/index.js",
    file: "lib/router/index.js",
    line,
    tags: [],
    ...extra,
  };
}

export function sampleChore(extra: Partial<Chore> = {}): Chore {
  return {
    id: "sq-s3504-lib-router-index",
    rule: "javascript:S3504",
    ruleName: "Variables should be declared with let or const",
    file: "lib/router/index.js",
    issues: [sampleIssue("I1", 12), sampleIssue("I2", 40)],
    severity: "MAJOR",
    types: ["CODE_SMELL"],
    oldest: "2026-01-01T00:00:00+0000",
    ...extra,
  };
}
