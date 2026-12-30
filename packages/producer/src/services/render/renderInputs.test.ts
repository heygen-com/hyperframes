import { afterEach, expect, it } from "vitest";
import {
  closeSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readProjectFile } from "@hyperframes/parsers/asset-resolution";
import { urlInputArgs } from "@hyperframes/engine";
import { checkRenderOutput, recordExport } from "@hyperframes/core/projects";
import { ArtifactTransaction } from "./artifactTransaction.js";
import { RenderInputs } from "./renderInputs.js";

const dirs: string[] = [];
function folder() {
  const dir = mkdtempSync(join(tmpdir(), "hf-input-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it.each(["ffmpeg", "compiler", "descriptor", "unknown"])(
  "keeps a finished film beside a %s input",
  async (source) => {
    const dir = folder();
    const output = join(dir, "Film.mp4");
    const alias = join(dir, "alias.mp4");
    const occupied = join(dir, "Film (2).mp4");
    writeFileSync(output, "input");
    writeFileSync(occupied, "mine");
    linkSync(output, alias);
    const reads = new RenderInputs();
    const tx = new ArtifactTransaction(
      output,
      "file",
      undefined,
      undefined,
      undefined,
      undefined,
      reads,
    );
    reads.run(() => {
      if (source === "ffmpeg") urlInputArgs(alias);
      if (source === "compiler") readProjectFile(alias);
      if (source === "unknown") reads.ids.add(null);
      if (source === "descriptor") {
        const fd = openSync(alias, "r");
        try {
          reads.observe(fd);
        } finally {
          closeSync(fd);
        }
      }
    });
    unlinkSync(alias);
    writeFileSync(tx.stagingPath, "film");
    await tx.commit();
    expect(readFileSync(output, "utf8")).toBe("input");
    expect(readFileSync(occupied, "utf8")).toBe("mine");
    expect(tx.destinationPath).toBe(join(dir, "Film (3).mp4"));
    expect(readFileSync(tx.destinationPath, "utf8")).toBe("film");
  },
);

it.each(["hls", "png-sequence"] as const)(
  "keeps a %s folder containing a source",
  async (format) => {
    const dir = folder();
    const output = join(dir, "frames");
    const name = format === "hls" ? "index.m3u8" : "frame.png";
    mkdirSync(output);
    const input = join(output, name);
    writeFileSync(input, "source");
    recordExport(output, format);
    const reads = new RenderInputs();
    const tx = new ArtifactTransaction(
      output,
      format,
      undefined,
      undefined,
      undefined,
      undefined,
      reads,
    );
    reads.run(() => readProjectFile(input));
    mkdirSync(tx.stagingPath);
    writeFileSync(join(tx.stagingPath, name), "new");
    await tx.commit();
    expect(readFileSync(input, "utf8")).toBe("source");
    expect(tx.destinationPath).toBe(join(dir, "frames (2)"));
    expect(readFileSync(join(tx.destinationPath, name), "utf8")).toBe("new");
    expect(() => checkRenderOutput(tx.destinationPath, format, [])).not.toThrow();
  },
);

it("keeps simultaneous renders' read sets separate", async () => {
  const dir = folder();
  const output = join(dir, "Film.mp4");
  writeFileSync(output, "old");
  const reads = new RenderInputs();
  const tx = new ArtifactTransaction(
    output,
    "file",
    undefined,
    undefined,
    undefined,
    undefined,
    reads,
  );
  await Promise.all(
    [reads, new RenderInputs()].map((scope, index) =>
      scope.run(async () => {
        await Promise.resolve();
        if (index) readProjectFile(output);
      }),
    ),
  );
  writeFileSync(tx.stagingPath, "new");
  await tx.commit();
  expect(readFileSync(output, "utf8")).toBe("new");
});
