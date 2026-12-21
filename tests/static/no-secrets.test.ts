import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "../..");
const SKIP = new Set(["node_modules", "dist", ".git", "data"]);

function walk(dir: string, files: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue;
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) walk(path, files);
    else files.push(path);
  }
  return files;
}

describe("public repo hygiene", () => {
  it("does not contain obvious live secrets or personal emails in tracked source", () => {
    const files = walk(ROOT).filter((file) => /\.(md|ts|json|yml|yaml|toml|example)$/.test(file));
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(text) && !file.endsWith("LICENSE")) {
        offenders.push(`${file}: email-like string`);
      }
      if (file.endsWith("no-secrets.test.ts")) continue;
      if (/sk_live_|xoxb-|ghp_[A-Za-z0-9]{20,}/.test(text)) {
        offenders.push(`${file}: live secret pattern`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
