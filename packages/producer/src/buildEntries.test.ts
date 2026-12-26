import { dirname, basename } from "node:path";
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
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

  // jsDelivr's sha384 of gsap@3.15.0, as a tag's integrity attribute would pin them: a render that skips the
  // download must run the bytes the preview's download brings.
  it("copies files that are the CDN's exact bytes", () => {
    const cdn: Record<string, string> = {
      "gsap.min.js": "XmJ9SoHtVOHoQUcKvFAzVXwdkKo1Ie3bhmSoIAkcdsHGaIrVJIkmozyq0FJeb/Ly",
      "CustomEase.min.js": "bk/dsRkKcZYqsQ8OzP86S+TVAAI6D7V0ApKLhj3ssXqZPNYYO77EXxOrTX+pp1g/",
      "MotionPathPlugin.min.js": "YAP0gHFFPxr8wOSUhn4e+TuP5bfNLSK+i4tU3G9qh+IDMZRxsjxzPkb+sg037k23",
    };
    const fromCore = createRequire(new URL("../../core/package.json", import.meta.url));
    for (const file of GSAP_VENDOR_FILES) {
      const got = createHash("sha384")
        .update(readFileSync(fromCore.resolve(`gsap/dist/${file}`)))
        .digest("base64");
      expect(`${file} ${got}`).toBe(`${file} ${cdn[file]}`);
    }
  });
});
