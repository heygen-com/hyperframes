import { dirname, basename } from "node:path";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { BUNDLES, CHUNK_NAMES, GSAP_VENDOR_FILES, WORKERS } from "../buildEntries.mjs";

describe("published build layout", () => {
  it("emits each worker and shared chunk beside the bundles, whose worker lookups probe their own directory", () => {
    const bundleDirs = new Set(BUNDLES.map(({ outfile }) => dirname(outfile)));
    expect([...bundleDirs]).toEqual(["dist"]);
    expect(dirname(CHUNK_NAMES)).toBe(".");
    expect(WORKERS.map(({ outfile }) => dirname(outfile))).toEqual([
      "dist",
      "dist",
      "dist",
      "dist",
    ]);
    expect(WORKERS.map(({ outfile }) => basename(outfile)).sort()).toEqual([
      "compileWorker.js",
      "healthWorkerThread.js",
      "hyperframeLintWorker.js",
      "shaderTransitionWorker.js",
    ]);
  });

  it("ships the GSAP files the CLI ships, so a page renders from the same bytes on either", () => {
    const cliBuild = readFileSync(
      new URL("../../cli/scripts/build-copy.mjs", import.meta.url),
      "utf-8",
    );
    const cliFiles = JSON.parse(cliBuild.match(/GSAP_VENDOR_FILES = (\[[^\]]+\])/)?.[1] ?? "[]");
    expect(cliFiles.length).toBeGreaterThan(0);
    expect(GSAP_VENDOR_FILES).toEqual(cliFiles);
  });
});
