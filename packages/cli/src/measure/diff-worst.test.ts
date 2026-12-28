import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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
