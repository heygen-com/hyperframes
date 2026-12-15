import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";

const runtime = __dirname;
const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });

// A direct write would read as a script's change and warn about the runtime's own volume.
it("sets media volume through setRuntimeVolume", () => {
  const direct = sources(runtime)
    .filter((file) => !file.endsWith("runtimeVolume.ts"))
    .flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .map((line, i) => ({ line: line.trim(), at: `${relative(runtime, file)}:${i + 1}` })),
    )
    .filter(({ line }) => /\.volume\s*=(?!=)/.test(line))
    // Envelope points are plain records, not media elements.
    .filter(({ line }) => !/^previous\.volume\b/.test(line))
    .map(({ at, line }) => `${at} ${line}`);
  expect(direct).toEqual([]);
});
