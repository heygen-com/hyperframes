// The image runs its probes from source before any build, so their imports may not reach a generated file.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { it } from "node:test";

const ROOT = resolve(import.meta.dirname, "../..");
const GENERATED = "packages/core/src/generated/";
const STATIC_IMPORT = /^\s*(?:import|export)\s+(?!type\s)(?:[^'";]*?\sfrom\s*)?["']([^"']+)["']/gm;
const DYNAMIC_IMPORT = /import\(\s*["']([^"']+)["']\s*\)/g;

export function probeEntries(dockerfile) {
  const fromEval = [...dockerfile.matchAll(/RUN bun -e '[^']*?from "\.\/([^"]+)"/g)].map(
    (m) => m[1],
  );
  const fromRun = [...dockerfile.matchAll(/RUN bun (packages\/\S+\.ts)/g)].map((m) => m[1]);
  return [...fromEval, ...fromRun];
}

function exportsOf(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).exports ?? {};
  } catch {
    return {}; // not a workspace package
  }
}

function workspaceTarget(specifier) {
  const match = /^@hyperframes\/([^/]+)(\/.+)?$/.exec(specifier);
  if (!match) return null;
  const dir = join(ROOT, "packages", match[1]);
  const entry = exportsOf(dir)[`.${match[2] ?? ""}`];
  const target = entry?.bun ?? entry?.import ?? entry;
  return typeof target === "string" ? join(dir, target) : null;
}

function sourceFile(path) {
  const bare = path.replace(/\.js$/, "");
  const candidates = [path, `${bare}.ts`, `${bare}.tsx`, join(bare, "index.ts")];
  return candidates.find((each) => existsSync(each)) ?? `${bare}.ts`;
}

const importsOf = (file) =>
  existsSync(file) && /\.(m?[jt]sx?)$/.test(file)
    ? [STATIC_IMPORT, DYNAMIC_IMPORT].flatMap((pattern) =>
        [...readFileSync(file, "utf8").matchAll(pattern)].map((match) => match[1]),
      )
    : [];

const resolveImport = (file, specifier) =>
  specifier.startsWith(".")
    ? sourceFile(resolve(dirname(file), specifier))
    : workspaceTarget(specifier);

/** Every repo file the entry loads at run time, and the generated core files any of them names. */
export function importClosure(entry) {
  const seen = new Set([resolve(ROOT, entry)]);
  const generated = [];
  for (const file of seen) {
    for (const target of importsOf(file).map((specifier) => resolveImport(file, specifier))) {
      if (!target) continue;
      const path = relative(ROOT, target);
      if (path.startsWith(GENERATED)) generated.push(`${relative(ROOT, file)} -> ${path}`);
      else seen.add(target);
    }
  }
  return generated;
}

it("the image's probes load no generated core file, which the image never builds", () => {
  const entries = probeEntries(
    readFileSync(join(ROOT, "packages/gcp-cloud-run/Dockerfile"), "utf8"),
  );
  assert.ok(entries.includes("packages/engine/src/services/browserManager.ts"), entries.join(", "));
  for (const entry of entries) assert.deepEqual(importClosure(entry), [], entry);
});
