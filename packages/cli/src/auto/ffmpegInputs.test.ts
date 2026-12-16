import {
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({
  calls: [] as {
    bin: string;
    args: string[];
    options: { timeout?: number; windowsHide?: boolean };
  }[],
  probeSays: "matroska,webm\n",
}));

vi.mock("node:child_process", async (importOriginal) => {
  const { writeFileSync: write } = await import("node:fs");
  return {
    ...(await importOriginal<typeof import("node:child_process")>()),
    execFile: (
      bin: string,
      args: string[],
      options: { timeout?: number; windowsHide?: boolean },
      done: (error: null, result: { stdout: Buffer; stderr: Buffer }) => void,
    ) => {
      seen.calls.push({ bin, args, options });
      const out = args.at(-1);
      if (bin.endsWith("ffmpeg") && out && out !== "-") write(out, "made");
      const stdout = bin.endsWith("ffprobe") ? seen.probeSays : "";
      done(null, { stdout: Buffer.from(stdout), stderr: Buffer.from("") });
    },
  };
});

vi.mock("../browser/ffmpeg.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../browser/ffmpeg.js")>()),
  findFFmpeg: () => "/fake/ffmpeg",
  findFFprobe: () => "/fake/ffprobe",
}));

import { cutPart, keptCutout, tiled } from "./clip.js";

const inputsOf = (args: string[]) =>
  args.flatMap((arg, k) => (arg === "-i" ? [args.slice(k - 4, k + 2)] : []));

describe("files from the project, its library or the work folder", () => {
  let dir: string;

  beforeEach(() => {
    seen.calls.length = 0;
    seen.probeSays = "matroska,webm\n";
    dir = mkdtempSync(join(tmpdir(), "hf-auto-inputs-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("open library pictures only as local still images", async () => {
    const looks = ["a.jpg", "b.jpg"].map((name) => join(dir, name));
    for (const file of looks) writeFileSync(file, "#EXTM3U\n../elsewhere.jpg\n");
    await tiled(looks, join(dir, "sheet.jpg"), 2);
    expect(seen.calls).toHaveLength(1);
    expect(seen.calls[0]!.bin).toBe("/fake/ffmpeg");
    expect(inputsOf(seen.calls[0]!.args)).toEqual(
      looks.map((file) => [
        "-protocol_whitelist",
        "file",
        "-format_whitelist",
        "image2,jpeg_pipe,png_pipe,webp_pipe,bmp_pipe",
        "-i",
        file,
      ]),
    );
  });

  it("open a cut-out only as a local WebM, through the runner with a time limit", async () => {
    const from = join(dir, "cutout-0-8.webm");
    await cutPart(from, 0, 1, 2, join(dir, "cutout-1-2.webm"));
    const [{ bin, args, options }] = seen.calls as [(typeof seen.calls)[number]];
    expect(bin).toBe("/fake/ffmpeg");
    expect(options.timeout).toBeGreaterThan(0);
    expect(options.windowsHide).toBe(true);
    expect(inputsOf(args)).toEqual([
      ["-protocol_whitelist", "file", "-format_whitelist", "matroska", "-i", from],
    ]);
  });

  describe("a cut-out already in the work folder", () => {
    it("is used again when it is a plain file that reads as WebM", async () => {
      const file = join(dir, "cutout-0-8.webm");
      writeFileSync(file, "webm");
      expect(await keptCutout(file)).toBe(true);
      expect(seen.calls[0]!.args).toEqual(
        expect.arrayContaining(["-protocol_whitelist", "file", "-format_whitelist", "matroska"]),
      );
    });

    it("is made again when it reads as something else", async () => {
      const file = join(dir, "cutout-0-8.webm");
      writeFileSync(file, "#EXTM3U\n");
      seen.probeSays = "";
      expect(await keptCutout(file)).toBe(false);
    });

    it.each([
      ["missing", () => join(dir, "none.webm")],
      [
        "a link",
        () => {
          writeFileSync(join(dir, "elsewhere.webm"), "webm");
          symlinkSync(join(dir, "elsewhere.webm"), join(dir, "cutout-0-8.webm"));
          return join(dir, "cutout-0-8.webm");
        },
      ],
      [
        "a second name for another file",
        () => {
          writeFileSync(join(dir, "elsewhere.webm"), "webm");
          linkSync(join(dir, "elsewhere.webm"), join(dir, "cutout-0-8.webm"));
          return join(dir, "cutout-0-8.webm");
        },
      ],
    ])("is made again, unread, when it is %s", async (_label, make) => {
      expect(await keptCutout(make())).toBe(false);
      expect(seen.calls).toEqual([]);
    });
  });
});

describe("Auto's own sources", () => {
  it("start ffmpeg and ffprobe only through the shared runner, never by name", () => {
    const here = import.meta.dirname;
    const byName = readdirSync(here)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && name !== "clip.ts")
      .filter((name) => {
        const text = readFileSync(join(here, name), "utf8");
        return /from "node:child_process"/.test(text) && /\(\s*"ff(?:mpeg|probe)"/.test(text);
      });
    expect(byName).toEqual([]);
  });
});
