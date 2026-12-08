import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(
  () => [] as { bin: string; args: string[]; options: { timeout?: number } }[],
);

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (
    bin: string,
    args: string[],
    options: { timeout?: number },
    done: (error: null, result: { stdout: Buffer; stderr: Buffer }) => void,
  ) => {
    calls.push({ bin, args, options });
    const told = {
      streams: [{ codec_type: "video", width: 640, height: 360 }],
      format: { duration: "3" },
    };
    done(null, { stdout: Buffer.from(JSON.stringify(told)), stderr: Buffer.from("") });
  },
}));

vi.mock("../browser/ffmpeg.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../browser/ffmpeg.js")>()),
  findFFmpeg: () => "/fake/ffmpeg",
  findFFprobe: () => "/fake/ffprobe",
}));

import { clipOf, lightSaid, scanned } from "./clip.js";
import { Refused } from "./refused.js";
import { Work } from "./work.js";

const MP4 = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
const page = (src: string) => `<html><body><video src="${src}"></video></body></html>`;

describe("the clip Auto reads", () => {
  let root: string;
  let project: string;

  const put = (rel: string, contents: Buffer | string, base = project) => {
    mkdirSync(dirname(join(base, rel)), { recursive: true });
    writeFileSync(join(base, rel), contents);
  };

  beforeEach(() => {
    calls.length = 0;
    root = mkdtempSync(join(tmpdir(), "hf-auto-clip-"));
    project = join(root, "project");
    mkdirSync(project);
    put("outside.mp4", MP4, root);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each([
    ["a climbing path", () => "../outside.mp4"],
    ["an absolute path", () => join(root, "outside.mp4")],
    [
      "a private project file",
      () => (put(".hyperframes/private.mp4", MP4), ".hyperframes/private.mp4"),
    ],
    [
      "a link to a file outside the project",
      () => (
        mkdirSync(join(project, "clips")),
        symlinkSync(join(root, "outside.mp4"), join(project, "clips/link.mp4")),
        "clips/link.mp4"
      ),
    ],
    ["a folder", () => (mkdirSync(join(project, "clips")), "clips")],
    ["a text file", () => (put("clip.mp4", "<html>not a video</html>"), "clip.mp4")],
    [
      "a playlist naming a file outside its folder",
      () => (put("list.m3u8", "#EXTM3U\n#EXTINF:1,\n../outside.mp4\n"), "list.m3u8"),
    ],
  ])("is refused before any decode when it is %s", async (_label, make) => {
    const src = make();
    put("index.html", page(src));
    await expect(clipOf(project)).rejects.toBeInstanceOf(Refused);
    expect(calls).toEqual([]);
  });

  it("is read only through the shared input arguments and a time limit", async () => {
    put("clips/a.mp4", MP4);
    put("index.html", page("clips/a.mp4"));
    const clip = await clipOf(project);
    await scanned(clip.path, join(project, ".hyperframes", "scan"));
    await lightSaid(clip.path, 1, clip);
    expect(calls.map((c) => c.bin)).toEqual(["/fake/ffprobe", "/fake/ffmpeg", "/fake/ffmpeg"]);
    for (const { args, options } of calls) {
      expect(args).toEqual(
        expect.arrayContaining(["-protocol_whitelist", "file", "-format_whitelist"]),
      );
      expect(options.timeout).toBeGreaterThan(0);
    }
  });

  it("is checked again when the work folder already holds a motion.json", async () => {
    put("clip.mp4", "<html>not a video</html>");
    put("index.html", page("clip.mp4"));
    const motion = { said: "", hands: false, heads: [], moves: [], fingers: [] };
    put(".hyperframes/auto/motion.json", JSON.stringify(motion));
    const work = await Work.create(join(project, ".hyperframes", "auto"), {
      project,
      library: root,
      clip: "clip.mp4",
      run_id: "r",
    });
    await expect(work.motion()).rejects.toBeInstanceOf(Refused);
    expect(calls).toEqual([]);
  });
});
