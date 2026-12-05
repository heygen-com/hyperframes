import { dirname, basename } from "node:path";
import { describe, expect, it } from "vitest";
import { BUNDLES, CHUNK_NAMES, WORKERS } from "../buildEntries.mjs";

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
});
