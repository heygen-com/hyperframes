import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { diffVideos, scoreLayerBatches } from "./diff.js";
import { clipFolder, noTools, REF_ARGS } from "./diff.test-helpers.js";
import { outDir, probeVideo, videoClip } from "./media.js";

const { dir, clip } = clipFolder("hf-diff-worst-test-");

describe.skipIf(noTools)("batched worstMoments frame extraction", () => {
  it("keeps unrelated files and earlier pictures in a reused output folder", async () => {
    const ref = clip("same.mp4", ["-f", "lavfi", "-i", "testsrc2=d=0.5:r=12:s=160x90"]);
    const out = outDir(join(dir, "shared"), "diff");
    const notes = join(out, "worst-notes.txt");
    const picture = join(out, "worst-01-cell.png");
    writeFileSync(notes, "My notes");
    writeFileSync(picture, "Previous comparison");

    const result = await diffVideos({ reference: ref, yours: ref, outDir: out });

    expect(result.ssim.frames).toBeGreaterThan(0);
    expect(result.worst).toEqual([]);
    expect(readFileSync(notes, "utf8")).toBe("My notes");
    expect(readFileSync(picture, "utf8")).toBe("Previous comparison");
  });

  it("retires only unchanged comparison pictures when a rerun finds fewer moments", async () => {
    const ref = clip("source.mp4", REF_ARGS);
    const yours = clip("marked.mp4", [
      "-i",
      ref,
      "-vf",
      "drawbox=x=40:y=40:w=80:h=60:color=red:t=fill",
    ]);
    const out = outDir(join(dir, "reused"), "diff");
    const notes = join(out, "worst-notes.txt");
    const second = join(out, "worst-02-original.png");
    const edited = join(out, "worst-02-cell.png");
    const sheet = join(out, "worst.jpg");
    writeFileSync(notes, "Keep my notes");
    const first = await diffVideos({ reference: ref, yours, outDir: out, worst: 2 });
    expect(first.worst).toHaveLength(2);
    expect(first.sheet).toBe(sheet);
    expect(existsSync(second)).toBe(true);
    writeFileSync(edited, "My annotations");

    const next = await diffVideos({ reference: ref, yours, outDir: out, worst: 1 });
    expect(next.worst).toHaveLength(1);
    expect(existsSync(second)).toBe(false);
    expect(existsSync(join(out, "worst-01-cell.png"))).toBe(true);
    expect(existsSync(sheet)).toBe(true);

    const last = await diffVideos({ reference: ref, yours: ref, outDir: out });
    expect(last.worst).toEqual([]);
    expect(existsSync(join(out, "worst-01-cell.png"))).toBe(false);
    expect(existsSync(sheet)).toBe(false);
    expect(readFileSync(notes, "utf8")).toBe("Keep my notes");
    expect(readFileSync(edited, "utf8")).toBe("My annotations");
  }, 30_000);

  it("keeps a person's picture even when the comparison wants its exact name", async () => {
    const ref = clip("original.mp4", REF_ARGS);
    const yours = clip("different.mp4", ["-i", ref, "-vf", "negate"]);
    const out = outDir(join(dir, "personal"), "diff");
    const personal = join(out, "worst-01-cell.png");
    writeFileSync(personal, "My own file");

    const result = await diffVideos({ reference: ref, yours, outDir: out, worst: 1 });

    expect(result.worst).toHaveLength(1);
    expect(readFileSync(personal, "utf8")).toBe("My own file");
    expect(result.worst[0]!.cell.picture).not.toBe(personal);
    expect(existsSync(result.worst[0]!.cell.picture)).toBe(true);
  });

  it("does not claim pictures another writer saved during sheet generation", async () => {
    const ref = clip("late.mp4", REF_ARGS);
    const yours = clip("inverted.mp4", ["-i", ref, "-vf", "negate"]);
    const out = outDir(join(dir, "interrupted"), "diff");
    const cell = join(out, "worst-01-cell.png");
    const sheet = join(out, "worst.jpg");
    const contact = await import("../capture/contactSheet.js");
    const generate = contact.createContactSheet;
    const build = vi.spyOn(contact, "createContactSheet").mockImplementationOnce((...args) => {
      writeFileSync(cell, "Editor cell");
      writeFileSync(sheet, "Editor sheet");
      return generate(...args);
    });
    try {
      const result = await diffVideos({ reference: ref, yours, outDir: out, worst: 1 });
      expect(build).toHaveBeenCalled();
      expect(result.sheet).toBeTruthy();
      expect(readFileSync(sheet, "utf8")).toBe("Editor sheet");
      await diffVideos({ reference: ref, yours: ref, outDir: out });
      expect(readFileSync(cell, "utf8")).toBe("Editor cell");
      expect(readFileSync(sheet, "utf8")).toBe("Editor sheet");
    } finally {
      build.mockRestore();
    }
  });

  it("writes distinct PNG pictures for distinct picked worst frames", async () => {
    const ref = clip("ref.mp4", REF_ARGS);
    const yours = clip("box.mp4", [
      ...["-i", ref, "-vf"],
      "drawbox=x=40:y=40:w=80:h=60:color=red:t=fill:enable='between(t,1,2)'",
    ]);
    const out = join(dir, "box");
    const r = await diffVideos({ reference: ref, yours, outDir: out });
    expect(r.worst.length).toBeGreaterThanOrEqual(2);
    expect(r.worst[0]!.frame).not.toBe(r.worst[1]!.frame);
    expect(
      readFileSync(join(out, "worst-01-original.png")).equals(
        readFileSync(join(out, "worst-02-original.png")),
      ),
    ).toBe(false);
    expect(
      readFileSync(join(out, "worst-01-yours.png")).equals(
        readFileSync(join(out, "worst-02-yours.png")),
      ),
    ).toBe(false);
  });

  it("scores --hide layer frames identically across multiple byte-budget batches", () => {
    const refPath = clip("layer-ref.mp4", [
      ...["-f", "lavfi", "-i", "testsrc2=d=0.5:r=12:s=160x90"],
    ]);
    const yoursPath = clip("layer-yours.mp4", [
      ...["-i", refPath, "-vf"],
      "drawbox=x=20:y=20:w=40:h=30:color=red:t=fill",
    ]);
    const info = probeVideo(refPath);
    const refClip = videoClip(refPath, 0, undefined, info);
    const yoursClip = videoClip(yoursPath, 0, undefined, info);
    const ks = [0, 1, 2, 3, 4, 5];
    const singleBatch = scoreLayerBatches(refClip, yoursClip, refClip, ks, ks.length, info);
    // Budget for 2 RGB frames per clip forces 3 batches across 6 frames.
    const twoFrameBudget = info.width * info.height * 3 * 2;
    const chunked = scoreLayerBatches(
      refClip,
      yoursClip,
      refClip,
      ks,
      ks.length,
      info,
      twoFrameBudget,
    );
    expect(chunked).toHaveLength(6);
    expect(chunked).toEqual(singleBatch);
  });
});
