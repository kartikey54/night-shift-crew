// Entry for `node --test test/`: newer Node versions resolve the folder through this package's `main`
// instead of scanning it, so this file loads every test file in the folder.
import { readdirSync } from "node:fs";

const here = new URL(".", import.meta.url);
const files = readdirSync(here).filter((name) => name.endsWith(".test.ts")).sort();
for (const name of files) {
  await import(new URL(name, here).href);
}
