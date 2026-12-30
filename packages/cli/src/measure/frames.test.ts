import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  linkSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "citty";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { findFFmpeg, findFFprobe } from "../browser/ffmpeg.js";
import events from "../commands/measure/events.js";
import frames from "../commands/measure/frames.js";
import * as media from "./media.js";

const ffmpeg = findFFmpeg();
const root = mkdtempSync(join(tmpdir(), "hf-measure-frames-"));
const clip = join(root, "cut.mp4");
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  vi.restoreAllMocks();
});

async function measure(out: string, args: string[]) {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await runCommand(frames, { rawArgs: [clip, "--out", out, "--width", "80", ...args] });
  return JSON.parse(log.mock.calls.at(-1)![0]);
}

describe.skipIf(!ffmpeg || !findFFprobe())("measure frames", () => {
  beforeAll(() => {
    execFileSync(ffmpeg!, [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=black:s=80x64:r=25:d=2",
      "-vf",
      "drawbox=color=white:t=fill:enable='gte(n,25)'",
      "-c:v",
      "libx264",
      clip,
    ]);
  });

  it.each([
    { cmd: "frames", args: ["--at", "0,1"], name: "at-01.png" },
    { cmd: "frames", args: ["--every", "0.04"], name: "every-0.04s-2.jpg" },
    { cmd: "frames", args: ["--range", "0,1"], name: "range-0-1s.jpg" },
    { cmd: "frames", args: ["--events"], name: "window-01-0.92s.jpg" },
    { cmd: "events", args: [], name: "events-0-2s.png" },
    { cmd: "events", args: ["--map"], name: "events-0-2s-map.json" },
  ])("keeps the source video when a generated output is $name", async ({ cmd, args, name }) => {
    const out = mkdtempSync(join(root, "collision-"));
    const target = join(out, name);
    const input = join(out, "input.mp4");
    copyFileSync(clip, target);
    if (process.platform === "win32") linkSync(target, input);
    else symlinkSync(target, input);
    vi.spyOn(console, "log").mockImplementation(() => {});

    const rawArgs = [input, "--out", out, ...args];
    const run =
      cmd === "frames" ? runCommand(frames, { rawArgs }) : runCommand(events, { rawArgs });
    await expect
      .soft(run)
      .rejects.toMatchObject({ cause: { message: expect.stringContaining("same file") } });
    expect(readFileSync(target).equals(readFileSync(clip))).toBe(true);
    expect(readdirSync(out).sort()).toEqual([name, "input.mp4"].sort());
  });

  it("protects the recording moved after decoding but before planning sheets", async () => {
    const out = mkdtempSync(join(root, "move-"));
    const input = join(out, "input.mp4");
    const target = join(out, "every-1s-1.jpg");
    copyFileSync(clip, input);
    const read = media.readPicked;
    vi.spyOn(media, "readPicked").mockImplementationOnce((...args) => {
      const decoded = read(...args);
      renameSync(input, target);
      return decoded;
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    const run = runCommand(frames, { rawArgs: [input, "--out", out, "--every", "1"] });
    await expect
      .soft(run)
      .rejects.toMatchObject({ cause: { message: expect.stringContaining("same file") } });
    expect(readFileSync(target).equals(readFileSync(clip))).toBe(true);
  });

  it("saves both event outputs over unrelated files", async () => {
    const out = mkdtempSync(join(root, "events-"));
    const strip = join(out, "events-0-2s.png");
    const file = join(out, "events-0-2s-map.json");
    for (const path of [file, strip]) writeFileSync(path, "previous export");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await runCommand(events, { rawArgs: [clip, "--out", out, "--map"] });
    expect(JSON.parse(log.mock.calls.at(-1)![0])).toMatchObject({ ok: true, strip, file });
    expect((await sharp(strip).metadata()).format).toBe("png");
    expect(JSON.parse(readFileSync(file, "utf8")).events).toContainEqual(
      expect.objectContaining({ type: "cut" }),
    );
  });

  it.each([
    { args: ["--range", "0,1"], files: ["range-00.png"], expected: ["range-0-1s.jpg"] },
    {
      args: ["--every", "0.04"],
      files: ["every-0-00.png", "every-1-00.png", "every-2-00.png"],
      expected: ["every-0.04s-1.jpg", "every-0.04s-2.jpg", "every-0.04s-3.jpg"],
    },
    { args: ["--events"], files: ["w1-00.png"], expected: ["window-01-0.92s.jpg"] },
  ])(
    "preserves existing pictures when making sheets with $args",
    async ({ args, files, expected }) => {
      const out = mkdtempSync(join(root, "out-"));
      const png = await sharp({ create: { width: 5, height: 3, channels: 3, background: "red" } })
        .png()
        .toBuffer();
      for (const file of files) writeFileSync(join(out, file), png);

      const result = await measure(out, args);
      const sheets: string[] = result.sheets ??
        result.windows?.map((w: { strip: string }) => w.strip) ?? [result.strip];
      expect(sheets).toEqual(expected.map((file) => join(out, file)));
      for (const path of sheets) expect((await sharp(path).metadata()).format).toBe("jpeg");
      for (const file of files) expect(readFileSync(join(out, file))).toEqual(png);
      expect(readdirSync(out).sort()).toEqual([...files, ...expected].sort());
    },
  );

  it("cleans up temporary tiles when the final sheet cannot be written", async () => {
    const out = mkdtempSync(join(root, "blocked-"));
    mkdirSync(join(out, "range-0-1s.jpg"));
    await expect(measure(out, ["--range", "0,1"])).rejects.toMatchObject({
      cause: { message: expect.stringContaining("range-0-1s.jpg") },
    });
    expect(readdirSync(out)).toEqual(["range-0-1s.jpg"]);
  });

  it("keeps the requested --at PNGs at their reported paths", async () => {
    const out = mkdtempSync(join(root, "at-"));
    const result = await measure(out, ["--at", "0,1"]);
    expect(result.frames).toMatchObject([
      { frame: 0, path: join(out, "at-00.png") },
      { frame: 25, path: join(out, "at-01.png") },
    ]);
    for (const { path } of result.frames) expect((await sharp(path).metadata()).format).toBe("png");
    expect(readdirSync(out).sort()).toEqual(["at-00.png", "at-01.png"]);
  });
});
