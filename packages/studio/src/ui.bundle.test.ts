import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  holdRefreshReadsWhile,
  onPreviewGestureHeld,
  releaseEndedGestureHolds,
} from "./player/lib/previewChannel";
import { onPreviewGestureHeld as onGestureDirect } from "./player/lib/previewGestureHold";

const STUDIO_ROOT = path.resolve(import.meta.dirname, "..");
const SRC_ROOT = path.join(STUDIO_ROOT, "src");
const DIST_ROOT = path.join(STUDIO_ROOT, "dist");
const EXTENSIONS = ["", ".ts", ".tsx", ".js", ".mjs"];

const FORBIDDEN_PACKAGES = [
  "@hyperframes/core",
  "@hyperframes/parsers",
  "@hyperframes/player",
  "@hyperframes/sdk",
  "@codemirror/",
  "mediabunny",
  "zustand",
];

function firstExistingFile(candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function resolveLocal(fromFile: string, specifier: string): string | null {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const withoutExt = base.replace(/\.(js|jsx|mjs)$/, "");
  return firstExistingFile([
    ...EXTENSIONS.map((ext) => `${base}${ext}`),
    `${withoutExt}.ts`,
    `${withoutExt}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ]);
}

function isTypeOnlyClause(clause: string): boolean {
  if (/^type\b/.test(clause)) return true;
  if (!clause.startsWith("{") || !clause.endsWith("}")) return false;
  const names = clause
    .slice(1, -1)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return names.length > 0 && names.every((name) => /^type\s+/.test(name));
}

function parseImportSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const fromRe = /(?:^|\n)\s*(?:import|export)\s+([\s\S]*?)\s+from\s+["']([^"']+)["']/g;
  for (const match of source.matchAll(fromRe)) {
    const clause = match[1]?.trim() ?? "";
    const spec = match[2];
    if (spec && !isTypeOnlyClause(clause)) specs.push(spec);
  }
  const sideEffectRe = /(?:^|\n)\s*import\s+["']([^"']+)["']/g;
  for (const match of source.matchAll(sideEffectRe)) {
    if (match[1]) specs.push(match[1]);
  }
  return specs;
}

function walkGraph(entryFile: string): { files: Set<string>; externals: Set<string> } {
  const files = new Set<string>();
  const externals = new Set<string>();
  const stack = [entryFile];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (files.has(current)) continue;
    files.add(current);
    const source = fs.readFileSync(current, "utf8");
    for (const spec of parseImportSpecifiers(source)) {
      if (spec.startsWith(".")) {
        const next = resolveLocal(current, spec);
        if (next && !files.has(next)) stack.push(next);
      } else {
        externals.add(spec);
      }
    }
  }
  return { files, externals };
}

function isForbiddenPackage(spec: string): boolean {
  return FORBIDDEN_PACKAGES.some((prefix) =>
    prefix.endsWith("/")
      ? spec.startsWith(prefix)
      : spec === prefix || spec.startsWith(`${prefix}/`),
  );
}

describe("@hyperframes/studio/ui bundle isolation", () => {
  it("never statically imports runtime/editor packages from src/ui.ts", () => {
    const { files, externals } = walkGraph(path.join(SRC_ROOT, "ui.ts"));
    const forbiddenExternals = [...externals].filter(isForbiddenPackage).sort();
    const leakedPlayerFiles = [...files]
      .map((file) => path.relative(SRC_ROOT, file))
      .filter(
        (rel) => rel === "player/lib/previewChannel.ts" || rel === "player/lib/studioLoads.ts",
      )
      .sort();

    expect(forbiddenExternals).toEqual([]);
    expect(leakedPlayerFiles).toEqual([]);
  });

  it("keeps built dist/ui.js chunk graph free of @hyperframes/core runtime imports", () => {
    const distEntry = path.join(DIST_ROOT, "ui.js");
    if (!fs.existsSync(distEntry)) return;
    const { externals } = walkGraph(distEntry);
    const forbiddenExternals = [...externals].filter(isForbiddenPackage).sort();
    expect(forbiddenExternals).toEqual([]);
  });

  it("shares gesture-hold state between previewChannel and previewGestureHold", () => {
    expect(onPreviewGestureHeld).toBe(onGestureDirect);
    let active = true;
    const seen: boolean[] = [];
    const unsubBefore = onGestureDirect((held) => seen.push(held));
    const lateSpy = vi.fn();
    holdRefreshReadsWhile(() => active);
    const unsubLate = onPreviewGestureHeld(lateSpy);
    expect(lateSpy).toHaveBeenCalledWith(true);
    active = false;
    releaseEndedGestureHolds();
    expect(seen).toEqual([true, false]);
    expect(lateSpy).toHaveBeenLastCalledWith(false);
    unsubBefore();
    unsubLate();
  });
});
