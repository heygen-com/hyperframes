import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

interface PackageManifest {
  exports: Record<string, unknown>;
  publishConfig?: { exports?: Record<string, unknown> };
}

function readManifest(): PackageManifest {
  return JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8")) as PackageManifest;
}

function collectRelativeImports(entryFile: string): Set<string> {
  const seen = new Set<string>();
  const queue = [entryFile];
  const external = new Set<string>();
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/from\s*["']([^"']+)["']/g)) {
      const spec = match[1]!;
      if (spec.startsWith(".")) queue.push(resolve(dirname(file), spec));
      else external.add(spec);
    }
  }
  return external;
}

describe("@hyperframes/studio-server/project-signature subpath", () => {
  it("exports ./project-signature in source and publishConfig manifests", () => {
    const manifest = readManifest();
    expect(manifest.exports["./project-signature"]).toBeDefined();
    expect(manifest.publishConfig?.exports?.["./project-signature"]).toBeDefined();
  });

  it("exposes signature helpers matching the root entry", async () => {
    const subpath = await import("@hyperframes/studio-server/project-signature");
    const root = await import("../index.js");
    const dir = mkdtempSync(join(tmpdir(), "hf-sig-subpath-"));
    try {
      writeFileSync(join(dir, "index.html"), "<h1>hello</h1>");
      expect(subpath.createProjectSignature(dir)).toBe(root.createProjectSignature(dir));
      expect(await subpath.createProjectSignatureAsync(dir)).toBe(
        await root.createProjectSignatureAsync(dir),
      );
      expect(subpath.affectsProjectSignature(dir, join(dir, "index.html"))).toBe(true);
      expect(subpath.STUDIO_SIGNATURE_MANIFEST_PATHS).toEqual(root.STUDIO_SIGNATURE_MANIFEST_PATHS);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("built dist/helpers/projectSignature.js stays free of server, parser, and compiler imports", () => {
    const builtEntry = join(PKG_DIR, "dist/helpers/projectSignature.js");
    expect(existsSync(builtEntry)).toBe(true);
    const external = collectRelativeImports(builtEntry);
    for (const forbidden of [
      "hono",
      "parse5",
      "linkedom",
      "postcss",
      "@hyperframes/core/compiler",
      "@hyperframes/parsers",
      "@hyperframes/share",
    ]) {
      expect(external.has(forbidden)).toBe(false);
    }
  });
});
