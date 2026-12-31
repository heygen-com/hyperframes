import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createFileServer } from "../fileServer.js";
import { RenderInputs } from "./renderInputs.js";
import { makeSoundCopies, SOUND_COPY_MAX_SOURCE_BYTES } from "./soundCopies.js";

const disk = vi.hoisted(() => ({ full: false }));
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  const statfsSync = (path: string) => ({
    ...fs.statfsSync(path),
    ...(disk.full && { bavail: 100_000, bsize: 1024 }),
  });
  return { ...fs, statfsSync };
});

const PICTURE = ["-f", "lavfi", "-i", "testsrc2=s=64x64:r=30:d=1"];
const TONE = ["-f", "lavfi", "-i", "sine=f=440:d=1"];
let projectDir = "";
let runs = 0;

const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);
const file = (name: string) => join(projectDir, name);
const kinds = (path: string) =>
  execFileSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", "--", path],
    { encoding: "utf8" },
  )
    .trim()
    .split(/\s+/);
const samples = (path: string) =>
  execFileSync("ffmpeg", ["-v", "error", "-i", path, "-map", "0:a", "-f", "md5", "-"]).toString();

type Source = { src: string; type: "audio" | "video" } | string;
const copiesOf = (...sources: Source[]) => copiesWhen(true, ...sources);

async function copiesWhen(on: boolean | undefined, ...sources: Source[]) {
  const info = vi.fn();
  const workDir = file(`work-${runs++}`);
  mkdirSync(workDir);
  const audios = sources.map((s) =>
    typeof s === "string" ? { src: s, type: "audio" as const } : s,
  );
  return {
    workDir,
    info,
    ...(await makeSoundCopies({ audios, on, projectDir, workDir, log: { info } })),
  };
}

beforeAll(() => {
  projectDir = mkdtempSync(join(tmpdir(), "hf-sound-copies-"));
  ffmpeg(...PICTURE, ...TONE, "-c:a", "aac", file("talk.mp4"));
  ffmpeg(...TONE, file("tone.mp3"));
  ffmpeg(...PICTURE, file("silent.mp4"));
  ffmpeg(...PICTURE, "-itsoffset", "0.4", ...TONE, "-c:a", "aac", file("late.mp4"));
  ffmpeg("-i", file("talk.mp4"), "-t", "0.8", "-map", "0:a", "-c", "copy", file("cut.m4a"));
  ffmpeg(
    "-i",
    file("talk.mp4"),
    "-i",
    file("cut.m4a"),
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-c",
    "copy",
    file("cut.mp4"),
  );
  ffmpeg(
    ...TONE,
    ...PICTURE,
    "-frames:v",
    "1",
    "-c:v",
    "mjpeg",
    "-pix_fmt",
    "yuvj420p",
    "-c:a",
    "aac",
    "-disposition:v",
    "attached_pic",
    file("cover.m4a"),
  );
  writeFileSync(file("broken.mp4"), "not a video");
});
afterEach(() => vi.unstubAllEnvs());
afterAll(() => rmSync(projectDir, { recursive: true, force: true }));

describe("makeSoundCopies", () => {
  it("copies the sound of a video file once, sample for sample, into the work folder", async () => {
    const { workDir, copies, word, info } = await copiesOf(
      "talk.mp4",
      "./talk.mp4",
      "talk.mp4?v=2",
    );
    const copy = copies.get(file("talk.mp4")) ?? "";
    expect([...copies.keys()]).toEqual([file("talk.mp4")]);
    expect(copy.startsWith(workDir)).toBe(true);
    expect(kinds(copy)).toEqual(["audio"]);
    expect(samples(copy)).toBe(samples(file("talk.mp4")));
    expect(word).toBe("copied");
    expect(info).not.toHaveBeenCalled();
  });

  it("still counts the original as a file the film is made from", async () => {
    const inputs = new RenderInputs();
    const { copies } = await inputs.run(() => copiesOf("talk.mp4"));
    expect(copies.size).toBe(1);
    expect(inputs.includesDestination(file("talk.mp4"))).toBe(true);
    expect(inputs.includesDestination(file("tone.mp3"))).toBe(false);
  });

  it("keeps the original of a file with nothing to leave out, without a word", async () => {
    const { copies, word, info } = await copiesOf(
      "tone.mp3",
      "cover.m4a",
      "silent.mp4",
      "gone.mp4",
      { src: "talk.mp4", type: "video" },
    );
    expect(copies.size).toBe(0);
    expect(word).toBeUndefined();
    expect(info).not.toHaveBeenCalled();
  });

  it("leaves out a source that is a URL, and still reads a file: address", async () => {
    const inline = `data:video/mp4;base64,${"A".repeat(20_000)}`;
    const urls = [inline, "blob:null/1", "HTTPS://example.com/talk.mp4"];
    for (const on of [true, false]) {
      const alone = await copiesWhen(on, ...urls);
      expect([alone.copies.size, alone.word]).toEqual([0, undefined]);
      expect(alone.info).not.toHaveBeenCalled();
    }
    expect((await copiesOf(...urls, "talk.mp4")).word).toBe("copied");
    expect((await copiesOf(pathToFileURL(file("talk.mp4")).href)).word).toBe("copied");
  });

  it("keeps the original above the size limit and opens nothing", async () => {
    ffmpeg("-i", file("talk.mp4"), "-c", "copy", file("huge.mp4"));
    truncateSync(file("huge.mp4"), SOUND_COPY_MAX_SOURCE_BYTES + 1);
    const { workDir, copies, word } = await copiesOf("huge.mp4");
    expect(copies.size).toBe(0);
    expect(word).toBe("too_large");
    expect(existsSync(join(workDir, "sound-copies"))).toBe(false);
    truncateSync(file("huge.mp4"), SOUND_COPY_MAX_SOURCE_BYTES);
    expect((await copiesOf("huge.mp4")).copies.size).toBe(1);
  });

  it("keeps the original and says why in one line when a copy fails, and still makes the others", async () => {
    const { copies, word, info } = await copiesOf("broken.mp4", "talk.mp4");
    expect([...copies.keys()]).toEqual([file("talk.mp4")]);
    expect(word).toBe("copied_some");
    expect((await copiesOf("broken.mp4")).word).toBe("failed");
    expect(info).toHaveBeenCalledTimes(1);
  });

  it("keeps the original when the copy would start or end at another time", async () => {
    for (const [name, word, line] of [
      ["late.mp4", "starts_late", "its sound starts late"],
      ["cut.mp4", "end_differs", "its sound ends at another time"],
    ] as const) {
      const kept = await copiesOf(name);
      expect([name, kept.copies.size, kept.word]).toEqual([name, 0, word]);
      expect(kept.info.mock.calls).toEqual([[expect.stringContaining(line)]]);
      expect((await copiesWhen(false, name)).word).toBe(word);
    }
  });

  it("switched off, makes no copy but reports that one would have been made", async () => {
    const off = await copiesWhen(false, "talk.mp4", "late.mp4");
    expect([off.copies.size, off.word]).toEqual([0, "eligible_off"]);
    expect(existsSync(join(off.workDir, "sound-copies"))).toBe(false);
    expect(off.info).not.toHaveBeenCalled();
  });

  it("does nothing and reports nothing when the caller makes no choice", async () => {
    const none = await copiesWhen(undefined, "talk.mp4");
    expect([none.copies.size, none.word]).toEqual([0, undefined]);
  });

  it("keeps the original on a disk that is nearly full", async () => {
    disk.full = true;
    const { copies, word, info } = await copiesOf("talk.mp4").finally(() => (disk.full = false));
    expect(copies.size).toBe(0);
    expect(word).toBe("disk_short");
    expect(info.mock.calls).toEqual([[expect.stringContaining("disk is short")]]);
  });

  it("reads its time limit per render, over the caller's choice: 0 makes none", async () => {
    vi.stubEnv("HF_SOUND_COPY_TIMEOUT_MS", "1");
    const slow = await copiesOf("talk.mp4");
    expect([slow.copies.size, slow.word]).toEqual([0, "too_slow"]);
    expect(slow.info.mock.calls).toEqual([[expect.stringContaining("HF_SOUND_COPY_TIMEOUT_MS")]]);
    vi.stubEnv("HF_SOUND_COPY_TIMEOUT_MS", "5000");
    expect((await copiesWhen(false, "talk.mp4")).copies.size).toBe(1);
    expect((await copiesWhen(undefined, "talk.mp4")).copies.size).toBe(1);
    vi.stubEnv("HF_SOUND_COPY_TIMEOUT_MS", "0");
    const off = await copiesOf("talk.mp4");
    expect([off.copies.size, off.word]).toEqual([0, "turned_off"]);
    expect(off.info).not.toHaveBeenCalled();
  });
});

describe("a file server with sound copies", () => {
  async function served(
    destination: string,
    soundCopies?: ReadonlyMap<string, string>,
    src = "talk.mp4?v=2",
  ) {
    const server = await createFileServer({ projectDir, soundCopies });
    try {
      const response = await fetch(new URL(src, `${server.url}/`), {
        headers: { "Sec-Fetch-Dest": destination },
      });
      const body = Buffer.from(await response.arrayBuffer());
      return { body, at: response.url.slice(server.url.length) };
    } finally {
      server.close();
    }
  }

  it("sends an <audio> to the copy at its own address, and everything else to the file", async () => {
    const { copies } = await copiesOf("talk.mp4");
    const original = { body: readFileSync(file("talk.mp4")), at: "/talk.mp4?v=2" };
    expect(await served("audio", copies)).toEqual({
      body: readFileSync(copies.get(file("talk.mp4"))!),
      at: "/talk.mp4?v=2&hf-sound-copy=1",
    });
    for (const destination of ["video", "empty"]) {
      expect(await served(destination, copies)).toEqual(original);
    }
    expect(await served("audio")).toEqual(original);
  });

  it.each([
    [".//talk.mp4", "//talk.mp4?hf-sound-copy=1"],
    ["..//talk.mp4", "//talk.mp4?hf-sound-copy=1"],
    [".//talk.mp4?v=2&w=a%20b", "//talk.mp4?v=2&w=a+b&hf-sound-copy=1"],
  ])("stays on this server when the path starts with two slashes: %s", async (src, at) => {
    const { copies } = await copiesOf(src);
    const body = readFileSync(copies.get(file("talk.mp4"))!);
    expect(await served("audio", copies, src)).toEqual({ body, at });
  });

  it("serves the file itself when its copy is gone", async () => {
    const gone = new Map([[file("talk.mp4"), file("no-such-copy.mp4")]]);
    expect((await served("audio", gone)).body).toEqual(readFileSync(file("talk.mp4")));
  });
});
