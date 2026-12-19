// The image runs its probes from source before any build: every file a probe loads must be tracked and copied first.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { it } from "node:test";

const ROOT = resolve(import.meta.dirname, "../..");
const STATIC_IMPORT = /^\s*(?:import|export)\s+(?!type\s)(?:[^'";]*?\sfrom\s*)?["']([^"']+)["']/gm;

/** Each probe the Dockerfile runs from source, with the paths copied into the image before it. */
export function probes(dockerfile) {
  const copied = [];
  const found = [];
  for (const line of dockerfile.split("\n")) {
    const copy = /^COPY (?!--)(.+) \S+$/.exec(line);
    if (copy) copied.push(...copy[1].split(/\s+/));
    const entry =
      /^RUN bun -e '[^']*?from "\.\/([^"]+)"/.exec(line)?.[1] ??
      /^(?:RUN|\s*&&) bun (packages\/\S+\.ts)/.exec(line)?.[1];
    if (entry) found.push({ entry, copied: [...copied] });
  }
  return found;
}

function exportsOf(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).exports ?? {};
  } catch {
    return {}; // not a workspace package
  }
}

const runtimeTarget = (entry) =>
  typeof entry === "string"
    ? entry
    : entry && runtimeTarget(entry.bun ?? entry.import ?? entry.default);

function workspaceTarget(specifier) {
  const match = /^(@hyperframes\/[^/]+)(\/.+)?$/.exec(specifier);
  if (!match) return undefined;
  const dir = join(ROOT, "packages", match[1].slice("@hyperframes/".length));
  const target = runtimeTarget(exportsOf(dir)[`.${match[2] ?? ""}`]);
  return target ? join(dir, target) : null;
}

function sourceFile(path) {
  const bare = path.replace(/\.js$/, "");
  const candidates = [path, `${bare}.ts`, `${bare}.tsx`, join(bare, "index.ts")];
  return candidates.find((each) => existsSync(each)) ?? `${bare}.ts`;
}

const importsOf = (file) =>
  existsSync(file) && /\.(m?[jt]sx?)$/.test(file)
    ? [...readFileSync(file, "utf8").matchAll(STATIC_IMPORT)].map((match) => match[1])
    : [];

const resolveImport = (file, specifier) =>
  specifier.startsWith(".")
    ? sourceFile(resolve(dirname(file), specifier))
    : workspaceTarget(specifier);

/** The repo files a probe loads that the image does not have at that step: untracked, not copied, or unresolved. */
export function missingInImage({ entry, copied }, tracked) {
  const inImage = (path) =>
    tracked.has(path) &&
    copied.some((from) => path === from || path.startsWith(from.replace(/\/?$/, "/")));
  const seen = new Set([resolve(ROOT, entry)]);
  const missing = [];
  for (const file of seen) {
    const from = relative(ROOT, file);
    if (!inImage(from)) missing.push(from);
    for (const specifier of importsOf(file)) {
      const target = resolveImport(file, specifier);
      if (target === null) missing.push(`${from} -> ${specifier} (unresolved)`);
      else if (target) seen.add(target);
    }
  }
  return missing;
}

it("every file the image's probes load is tracked and copied in before the probe runs", () => {
  const tracked = new Set(
    execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).split("\n"),
  );
  const found = probes(readFileSync(join(ROOT, "packages/gcp-cloud-run/Dockerfile"), "utf8"));
  const entries = found.map((probe) => probe.entry);
  for (const probe of [
    "engine/src/services/browserManager.ts",
    "aws-lambda/scripts/probe-beginframe.ts",
  ])
    assert.ok(entries.includes(`packages/${probe}`), entries.join(", "));
  for (const probe of found) assert.deepEqual(missingInImage(probe, tracked), [], probe.entry);
});
