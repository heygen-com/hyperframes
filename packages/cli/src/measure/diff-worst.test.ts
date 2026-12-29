import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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

  it("replaces only the current cells and sheet on a rerun with fewer or no moments", async () => {
    const ref = clip("source.mp4", REF_ARGS);
    const yours = clip("marked.mp4", ["-i", ref, "-vf", "negate"]);
    const out = outDir(join(dir, "reused"), "diff");
    const cells = join(out, "worst-cells");
    const previous = join(out, "worst-01-cell.png");
    const sheet = join(out, "worst.jpg");
    writeFileSync(previous, "Old cell");
    writeFileSync(sheet, "Old sheet");
    writeFileSync(join(out, ".hyperframes-diff-pictures"), "Not a record");
    const first = await diffVideos({ reference: ref, yours, outDir: out, worst: 2 });
    expect(first.sheet).toBe(sheet);
    expect(readFileSync(sheet, "utf8")).not.toBe("Old sheet");
    expect(first.worst[0]!.cell.picture).toBe(join(cells, "worst-01-cell.png"));
    expect(readdirSync(cells)).toHaveLength(6);
    const extras = [
      ".DS_Store",
      "Thumbs.db",
      "desktop.ini",
      "._worst-01-cell.png",
      "notes.txt",
      "worst-01-notes.png",
      "worst-00-cell.png",
      "worst-001-yours.png",
    ];
    for (const file of extras) writeFileSync(join(cells, file), "Keep me");

    const next = await diffVideos({ reference: ref, yours, outDir: out, worst: 1 });
    expect(next.sheet).toBe(sheet);
    expect(next.worst).toHaveLength(1);
    expect(readdirSync(cells).sort()).toEqual(
      ["worst-01-cell.png", "worst-01-original.png", "worst-01-yours.png", ...extras].sort(),
    );
    const last = await diffVideos({ reference: ref, yours: ref, outDir: out });
    expect(last.worst).toEqual([]);
    expect(last.sheet).toBeUndefined();
    expect(existsSync(sheet)).toBe(false);
    expect(readdirSync(cells).sort()).toEqual(extras.sort());
    for (const file of extras) expect(readFileSync(join(cells, file), "utf8")).toBe("Keep me");
    expect(readFileSync(previous, "utf8")).toBe("Old cell");
    expect(readFileSync(join(out, ".hyperframes-diff-pictures"), "utf8")).toBe("Not a record");
  }, 30_000);

  it.each(["link", "file"])(
    "preserves unexpected contents at the cells path (%s)",
    async (kind) => {
      const ref = clip("same-" + kind + ".mp4", REF_ARGS);
      const out = outDir(join(dir, kind), "diff");
      const cells = join(out, "worst-cells");
      const other = join(dir, "own");
      if (kind === "link") {
        mkdirSync(other);
        symlinkSync(other, cells, "junction");
      }
      const note = kind === "file" ? cells : join(cells, "notes.txt");
      writeFileSync(note, "My notes");
      await expect(diffVideos({ reference: ref, yours: ref, outDir: out })).rejects.toThrow(
        /worst-cells/,
      );
      expect(readFileSync(note, "utf8")).toBe("My notes");
    },
  );

  it("clears partial pictures from a stopped comparison on the next run", async () => {
    const ref = clip("stop.mp4", REF_ARGS);
    const yours = clip("stop-marked.mp4", ["-i", ref, "-vf", "negate"]);
    const out = outDir(join(dir, "stopped"), "diff");
    const cells = join(out, "worst-cells");
    const sheets = await import("../capture/contactSheet.js");
    const sheet = vi
      .spyOn(sheets, "createContactSheet")
      .mockRejectedValueOnce(new Error("stopped"));
    try {
      await expect(diffVideos({ reference: ref, yours, outDir: out, worst: 1 })).rejects.toThrow(
        "stopped",
      );
      expect(readdirSync(cells)).toHaveLength(3);
      expect(readdirSync(out).some((name) => name.startsWith(".hf-diff-"))).toBe(false);
      await diffVideos({ reference: ref, yours: ref, outDir: out });
      expect(readdirSync(cells)).toEqual([]);
    } finally {
      sheet.mockRestore();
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
      readFileSync(join(out, "worst-cells", "worst-01-original.png")).equals(
        readFileSync(join(out, "worst-cells", "worst-02-original.png")),
      ),
    ).toBe(false);
    expect(
      readFileSync(join(out, "worst-cells", "worst-01-yours.png")).equals(
        readFileSync(join(out, "worst-cells", "worst-02-yours.png")),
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
