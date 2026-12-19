import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FFMPEG, NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";
import { findMissingFrame } from "./missingFrame.js";

// More packet times than the look keeps, so it reads a cut tail.
const FRAMES = 600;
const dir = mkdtempSync(join(tmpdir(), "hf-missing-frame-"));
const ffmpeg = (...args: string[]) =>
  execFileSync(FFMPEG, ["-nostdin", "-v", "error", "-y", ...args]);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(NO_FFMPEG).each([
  ["h264 at 30 fps", "30", 30, ["-c:v", "libx264", "-bf", "0"]],
  ["h264 at 29.97 fps", "30000/1001", 30000 / 1001, ["-c:v", "libx264", "-bf", "0"]],
  [
    "h265 with B-frames at 24 fps",
    "24",
    24,
    ["-c:v", "libx265", "-x265-params", "log-level=error"],
  ],
])("findMissingFrame, %s", (name, rate, fps, encoder) => {
  const file = (suffix: string) => join(dir, `${name.replace(/\W+/g, "-")}-${suffix}.mp4`);
  const source = file("full");
  beforeAll(() => {
    const input = `testsrc2=size=64x64:rate=${rate}`;
    const planned = ["-frames:v", String(FRAMES), "-pix_fmt", "yuv420p"];
    ffmpeg("-f", "lavfi", "-i", input, ...planned, ...encoder, source);
  });

  it.each([
    ["last", `gte(n,${FRAMES - 1})`],
    ["earlier", "eq(n,20)"],
  ])("finds the %s frame gone after dropping %s", async (missing, dropped) => {
    const short = file(`without-${dropped.replace(/\W+/g, "-")}`);
    // In presentation order the file's final frame may not be its final packet, so the last one is cut by time.
    const cut =
      missing === "last"
        ? ["-frames:v", String(FRAMES - 1), ...encoder]
        : ["-c", "copy", "-bsf:v", `noise=drop='${dropped}'`];
    ffmpeg("-copyts", "-i", source, ...cut, short);
    expect(await findMissingFrame(short, FRAMES, fps)).toBe(missing);
    const late = file(`late-${missing}`);
    ffmpeg("-itsoffset", "1.5", "-i", short, "-c", "copy", "-copyts", late);
    expect(await findMissingFrame(late, FRAMES, fps)).toBe(missing);
  });
});

it.skipIf(NO_FFMPEG)("finds the last frame gone from a video planned as two", async () => {
  const one = join(dir, "one.mp4");
  ffmpeg("-f", "lavfi", "-i", "testsrc2=size=64x64:rate=30", "-frames:v", "1", one);
  expect(await findMissingFrame(one, 2, 30)).toBe("last");
});

it("says unknown for a file it cannot read, and does not throw", async () => {
  const broken = join(dir, "broken.mp4");
  writeFileSync(broken, "not a video");
  expect(await findMissingFrame(broken, FRAMES, 30)).toBe("unknown");
});
