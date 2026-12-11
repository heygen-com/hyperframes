import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { diffVideos } from "./diff.js";
import { clipFolder, noTools, REF_ARGS } from "./diff.test-helpers.js";

const { dir, clip } = clipFolder("hf-diff-worst-test-");

describe.skipIf(noTools)("batched worstMoments frame extraction", () => {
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
});
