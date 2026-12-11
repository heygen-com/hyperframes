import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isStudioHoldSet } from "./gsapParserExports.js";
import type { GsapAnimation } from "./gsapSerialize.js";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const IMPORT_SPECIFIER = /\b(?:import|export)\b[\s\S]*?\bfrom\s+["']([^"']+)["']/g;

function collectReachableSpecifiers(entryFile: string): Set<string> {
  const visitedFiles = new Set<string>();
  const specifiers = new Set<string>();
  const queue = [resolve(SRC_DIR, entryFile)];

  while (queue.length > 0) {
    const file = queue.pop()!;
    if (visitedFiles.has(file)) continue;
    visitedFiles.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(IMPORT_SPECIFIER)) {
      const spec = match[1]!;
      specifiers.add(spec);
      if (!spec.startsWith(".")) continue;
      const base = resolve(dirname(file), spec.replace(/\.js$/, ""));
      for (const candidate of [`${base}.ts`, `${base}/index.ts`]) {
        try {
          readFileSync(candidate, "utf8");
          queue.push(candidate);
          break;
        } catch {
          // Try next extension.
        }
      }
    }
  }
  return specifiers;
}

describe("gsapParserExports browser-safe surface", () => {
  it("does not reach recast or @babel/parser from gsapParserExports or the package root", () => {
    for (const entry of ["gsapParserExports.ts", "index.ts"]) {
      const specs = collectReachableSpecifiers(entry);
      expect(specs.has("recast")).toBe(false);
      expect(specs.has("@babel/parser")).toBe(false);
      expect([...specs].some((s) => /(?:^|\/)gsapParser(?:\.js|\.ts)?$/.test(s))).toBe(false);
    }
  });

  it("identifies Studio pre-keyframe position hold set() tweens", () => {
    const hold = {
      id: "anim-1",
      method: "set",
      targetSelector: "#box",
      properties: { x: 10, data: "hf-hold" },
    } as GsapAnimation;
    const regularSet = {
      id: "anim-2",
      method: "set",
      targetSelector: "#box",
      properties: { x: 10 },
    } as GsapAnimation;
    const regularTo = {
      id: "anim-3",
      method: "to",
      targetSelector: "#box",
      properties: { x: 10, data: "hf-hold" },
    } as GsapAnimation;

    expect(isStudioHoldSet(hold)).toBe(true);
    expect(isStudioHoldSet(regularSet)).toBe(false);
    expect(isStudioHoldSet(regularTo)).toBe(false);
  });
});
