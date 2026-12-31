import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FFMPEG_PATH_ENV, FFPROBE_PATH_ENV, findFFmpeg, findFFprobe } from "../browser/ffmpeg.js";
import { cutClip, cutSound, cutStill } from "../commands/measure/extract.js";
import { probeReport } from "../commands/measure/probe.js";
import { measureOutputs } from "./outputPath.js";
import { probeVideo } from "./media.js";

const ffmpeg = findFFmpeg();
const ffprobe = findFFprobe();
const root = mkdtempSync(join(tmpdir(), "hf-measure-output-"));
const original = join(root, "original.mp4");
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe.skipIf(!ffmpeg || !ffprobe)("keeping the original recording", () => {
  beforeAll(() => {
    execFileSync(ffmpeg!, [
      ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=10:duration=2"],
      ...["-f", "lavfi", "-i", "sine=duration=2", "-c:v", "libx264", "-c:a", "aac", original],
    ]);
  });

  function recording() {
    const file = join(mkdtempSync(join(root, "case-")), "clip.mp4");
    copyFileSync(original, file);
    return file;
  }

  function extract(input: string, out: string) {
    return cutClip(probeVideo(input), 0, 0.5, [0, 0, 64, 64], out);
  }

  for (const run of [extract, probeReport]) {
    describe(run.name, () => {
      it("refuses the input as output and leaves every byte in place", () => {
        const input = recording();
        expect(() => run(input, input)).toThrow(/same file/);
        expect(readFileSync(input)).toEqual(readFileSync(original));
      });

      it("treats a change of case like the underlying file system", () => {
        const input = recording();
        const out = join(dirname(input), "CLIP.MP4");
        if (lstatSync(out, { throwIfNoEntry: false })) {
          expect(() => run(input, out)).toThrow(/same file/);
        } else {
          run(input, out);
          expect(lstatSync(out).size).toBeGreaterThan(0);
        }
        expect(readFileSync(input)).toEqual(readFileSync(original));
      });

      it("preserves a hard link to the input", () => {
        const input = recording();
        const out = input + ".mp4";
        linkSync(input, out);
        expect(() => run(input, out)).toThrow(/same file/);
        expect(lstatSync(out).nlink).toBe(2);
      });

      it("protects the target when the input is a symbolic link", () => {
        const target = recording();
        const input = target + ".mp4";
        symlinkSync(target, input);
        expect(() => run(input, target)).toThrow(/same file/);
        expect(readFileSync(target)).toEqual(readFileSync(original));
      });
    });
  }

  it.skipIf(process.platform === "win32").each([
    { command: "extract", args: ["--to", "0.5", "--out"] },
    { command: "probe", args: ["--normalize"] },
  ])(
    "reads a literal file: name during $command",
    ({ command, args }) => {
      const target = recording();
      const cwd = dirname(target);
      writeFileSync(join(cwd, "file:clip.mp4"), "");
      const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
      const result = spawnSync(
        "bun",
        ["run", cli, "measure", command, "file:clip.mp4", ...args, "clip.mp4", "--json"],
        {
          cwd,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            HOME: cwd,
            CI: "1",
            [FFMPEG_PATH_ENV]: ffmpeg,
            [FFPROBE_PATH_ENV]: ffprobe,
          },
          timeout: 30_000,
        },
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("ffprobe cannot read");
      expect(readFileSync(target)).toEqual(readFileSync(original));
    },
    60_000,
  );

  it.each(["publish", "write"] as const)(
    "checks again at %s when the destination becomes an input link",
    (method) => {
      const input = recording();
      const output = measureOutputs(input)(dirname(input), "late.png");
      linkSync(input, output.path);
      const staged = input + ".tmp";
      writeFileSync(staged, "new frame");

      expect(() => output[method](staged)).toThrow(/same file/);
      const fd = openSync(input, "r");
      try {
        const { dev, ino } = fstatSync(fd, { bigint: true });
        expect(lstatSync(output.path, { bigint: true })).toMatchObject({ dev, ino, nlink: 2n });
        expect(readFileSync(fd)).toEqual(readFileSync(original));
      } finally {
        closeSync(fd);
      }
    },
  );

  it.each(["publish", "write"] as const)("keeps the recording moved before %s", (method) => {
    const input = recording();
    const output = measureOutputs(input)(dirname(input), "moved.png");
    renameSync(input, output.path);
    const staged = input + ".tmp";
    writeFileSync(staged, "new frame");
    expect(() => output[method](staged)).toThrow(/same file/);
    expect(readFileSync(output.path)).toEqual(readFileSync(original));
  });

  it("preserves a link to the input when extracting a still", async () => {
    const input = recording();
    const video = probeVideo(input);
    const still = input + ".png";
    symlinkSync(input, still);
    await expect(cutStill(video, 0, [0, 0, 64, 64], still)).rejects.toThrow(/same file/);
    expect(lstatSync(still).isSymbolicLink()).toBe(true);
  });

  it("preserves a link to the input when extracting sound", () => {
    const input = recording();
    const video = probeVideo(input);
    const sound = input + ".wav";
    symlinkSync(input, sound);
    expect(() => cutSound(video, 0, 1, sound)).toThrow(/same file/);
    expect(lstatSync(sound).isSymbolicLink()).toBe(true);
  });

  it("can still replace an unrelated output link with a short, silent clip", () => {
    const input = recording();
    const out = input + ".mp4";
    const other = input + ".txt";
    writeFileSync(other, "keep");
    symlinkSync(other, out);
    extract(input, out);
    expect(lstatSync(out).isFile()).toBe(true);
    expect(probeVideo(out)).toMatchObject({ frames: 5, audio: false });
    expect(readFileSync(other, "utf8")).toBe("keep");
    expect(readFileSync(input)).toEqual(readFileSync(original));
  });
});
