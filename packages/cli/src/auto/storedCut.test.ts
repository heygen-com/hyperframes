import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Clip, cutOf, storedCut } from "./clip.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

/** Each frame's mean brightness, in decode order. */
function brightness(file: string): number[] {
  const { stdout } = spawnSync(
    "ffmpeg",
    ["-v", "error", "-i", file, "-vf", "scale=8:8,format=gray", "-f", "rawvideo", "-"],
    { maxBuffer: 1 << 24 },
  );
  const frames: number[] = [];
  for (let at = 0; at + 64 <= stdout.length; at += 64)
    frames.push(stdout.subarray(at, at + 64).reduce((sum, v) => sum + v, 0) / 64);
  return frames;
}

describe.skipIf(!hasFfmpeg)("storedCut", () => {
  const made: string[] = [];
  afterEach(() => made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  it("sends frame n of the footage cutOf makes, for a clip whose frames start late and are unevenly spaced", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-auto-stored-cut-"));
    made.push(dir);
    const path = join(dir, "clip.mp4");
    // Frame n is n * 4 bright; every fourth gap is 30 % longer and the first frame lands at 0.087 s, as phone footage does.
    const source = spawnSync("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i", "color=c=black:s=64x112:r=30:d=2"],
      ...["-vf", "geq=lum='min(255,4*N)':cb=128:cr=128,setpts='(N+floor(N/4)*0.3)/30/TB+0.087/TB'"],
      ...["-fps_mode", "passthrough", "-c:v", "libx264", "-pix_fmt", "yuv420p", path],
    ]);
    expect(source.status).toBe(0);
    const clip: Clip = {
      src: "clip.mp4",
      path,
      tag: "",
      seconds: 2,
      width: 64,
      height: 112,
      sound: false,
    };
    const p = { start: 0.6, end: 1.2 };

    const footage = brightness(await cutOf(p, clip, dir));
    const sent = brightness((await storedCut(p, clip, join(dir, "sent.mp4"))).file);

    expect(footage.length).toBeGreaterThan(10);
    footage.forEach((level, n) => expect(Math.abs((sent[n] ?? -99) - level)).toBeLessThan(2));
  });
});
