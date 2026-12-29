import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { lintHyperframeHtml } from "../hyperframeLinter.js";

describe("registry examples", () => {
  it("play-mode stats scene has no lint errors", async () => {
    const path = resolve(
      __dirname,
      "../../../../registry/examples/play-mode/compositions/stats.html",
    );
    // `init` replaces the placeholder with the video's length.
    const html = readFileSync(path, "utf8").replaceAll("__VIDEO_DURATION__", "10");

    const result = await lintHyperframeHtml(html, { filePath: path, isSubComposition: true });

    expect(result.findings.filter((f) => f.severity === "error")).toEqual([]);
  });
});
