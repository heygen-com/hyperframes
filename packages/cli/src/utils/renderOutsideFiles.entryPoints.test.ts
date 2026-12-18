import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = dirname(dirname(fileURLToPath(import.meta.url)));

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [path] : [];
  });

const STARTS_PRODUCER_RENDER = /\b(?:createRenderJob|executeRenderJob|exportAudioMix)\s*\(/;
const BARE_DECISION = /allowOutsideProjectAssets\s*[:=]\s*outsideAssetsAllowed\s*\(/;
const SHARED_DECISION =
  /import\s*\{[^}]*\boutsideAssetsAllowedOrWarn\b[^}]*\}\s*from\s*"[^"]*renderOutsideFiles\.js"/;

const files = sourceFiles(SRC).map((path) => ({
  name: relative(SRC, path).split("\\").join("/"),
  text: readFileSync(path, "utf-8"),
}));

// Studio's render button follows the rule of the preview it was opened from, not the CLI's own-projects rule.
const STUDIO_RENDER = "server/studioServer.ts";

describe("every CLI command that starts a producer render", () => {
  const entryPoints = files.filter((file) => STARTS_PRODUCER_RENDER.test(file.text));

  it("is known, so a new one is checked here before it ships", () => {
    expect(entryPoints.map((file) => file.name).sort()).toEqual([
      "commands/audio.ts",
      "commands/benchmark.ts",
      "commands/render.ts",
      STUDIO_RENDER,
    ]);
  });

  it("decides outside files with the shared own-projects helper", () => {
    for (const file of entryPoints.filter((entry) => entry.name !== STUDIO_RENDER)) {
      expect(file.text, file.name).toMatch(SHARED_DECISION);
      expect(file.text, file.name).not.toMatch(BARE_DECISION);
    }
  });

  it("includes the batch, which decides once for every row", () => {
    const batch = files.find((file) => file.name === "commands/render/execute.ts");
    expect(batch?.text).toMatch(SHARED_DECISION);
  });
});
