import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const IMPORT = /(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g;

describe("drive/sync import boundary", () => {
  it("imports only node:* and its own folder", () => {
    const offenders: string[] = [];
    for (const name of readdirSync(here).filter(
      (file) => file.endsWith(".ts") && !file.endsWith(".test.ts"),
    )) {
      const source = readFileSync(join(here, name), "utf8");
      for (const [, specifier] of source.matchAll(IMPORT)) {
        const ok = specifier!.startsWith("node:") || /^\.\/[\w.]+\.js$/.test(specifier!);
        if (!ok) offenders.push(`${name}: ${specifier}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
