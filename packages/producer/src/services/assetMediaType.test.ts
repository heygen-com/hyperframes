import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import { NOT_MEDIA_PAYLOAD, NotMediaPayloadError, ownerFilesOf } from "@hyperframes/engine";
import {
  ASSET_MEDIA_TYPE_MISMATCH,
  AssetMediaTypeMismatchError,
  dropMediaOutsideProject,
  mediaProfileMatchesElementType,
  preflightCompositionAssetMediaTypes,
} from "./assetMediaType.js";
import { defaultLogger } from "../logger.js";
import { synthesizeMediaFixture } from "./mediaTypeTestFixtures.js";

describe("preflightCompositionAssetMediaTypes", () => {
  const fixtureDir = mkdtempSync(join(tmpdir(), "hf-media-type-preflight-"));
  const projectDir = join(fixtureDir, "project");
  const compiledDir = join(fixtureDir, "compiled");
  const stillPath = join(projectDir, "extensionless-still");
  const videoPath = join(projectDir, "extensionless-video");
  const audioPath = join(projectDir, "extensionless-audio");
  const mixedPath = join(projectDir, "extensionless-mixed");

  beforeAll(() => {
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(compiledDir, { recursive: true });
    synthesizeMediaFixture([
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=32x32:d=0.1",
      "-frames:v",
      "1",
      "-c:v",
      "png",
      "-f",
      "image2",
      stillPath,
    ]);
    synthesizeMediaFixture([
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=32x32:d=1:r=30",
      "-c:v",
      "mpeg4",
      "-f",
      "mp4",
      videoPath,
    ]);
    synthesizeMediaFixture([
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=1",
      "-c:a",
      "pcm_s16le",
      "-f",
      "wav",
      audioPath,
    ]);
    synthesizeMediaFixture([
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=32x32:d=1:r=30",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=880:duration=1",
      "-shortest",
      "-c:v",
      "mpeg4",
      "-c:a",
      "aac",
      "-f",
      "mp4",
      mixedPath,
    ]);
  }, 30_000);

  afterAll(() => {
    if (existsSync(fixtureDir)) rmSync(fixtureDir, { recursive: true, force: true });
  });

  function composition(input: { videoSrc?: string; audioSrc?: string; imageSrc?: string }) {
    return {
      videos: input.videoSrc
        ? [
            {
              id: "video-element",
              src: input.videoSrc,
              start: 0,
              end: 1,
              mediaStart: 0,
              loop: false,
              hasAudio: false,
            },
          ]
        : [],
      audios: input.audioSrc
        ? [
            {
              id: "audio-element",
              src: input.audioSrc,
              start: 0,
              end: 1,
              mediaStart: 0,
              layer: 0,
              type: "audio" as const,
            },
          ]
        : [],
      images: input.imageSrc
        ? [{ id: "image-element", src: input.imageSrc, start: 0, end: 1 }]
        : [],
    };
  }

  async function run(
    input: { videoSrc?: string; audioSrc?: string; imageSrc?: string },
    signal?: AbortSignal,
  ) {
    return preflightCompositionAssetMediaTypes({
      projectDir,
      compiledDir,
      composition: composition(input),
      signal,
    });
  }

  it("accepts valid extensionless image, video, and audio assets", async () => {
    await expect(
      run({
        imageSrc: "extensionless-still",
        videoSrc: "extensionless-video",
        audioSrc: "extensionless-audio",
      }),
    ).resolves.toBeUndefined();
  });

  it("ends with the stop reason, not a verdict on the files still waiting for a slot", async () => {
    const pages = Array.from({ length: 12 }, (_, i) => `page-${i}.mp4`);
    for (const page of pages) writeFileSync(join(projectDir, page), "<!doctype html>");
    const videos = pages.flatMap((page) => composition({ videoSrc: page }).videos);
    const stop = new AbortController();
    const reason = new Error("render stopped");

    const preflight = preflightCompositionAssetMediaTypes({
      ...{ projectDir, compiledDir, signal: stop.signal },
      composition: { ...composition({}), videos },
    });
    stop.abort(reason);

    await expect(preflight).rejects.toBe(reason);
  });

  it("accepts a mixed audio/video container for an audio element", async () => {
    await expect(run({ audioSrc: "extensionless-mixed" })).resolves.toBeUndefined();
  });

  it.each([
    { name: "image under video", input: { videoSrc: "extensionless-still" }, detected: "image" },
    { name: "video under image", input: { imageSrc: "extensionless-video" }, detected: "video" },
    { name: "audio under image", input: { imageSrc: "extensionless-audio" }, detected: "audio" },
    { name: "image under audio", input: { audioSrc: "extensionless-still" }, detected: "image" },
  ])("fails deterministically for $name", async ({ input, detected }) => {
    let caught: unknown;
    try {
      await run(input);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AssetMediaTypeMismatchError);
    expect(caught).toMatchObject({
      code: ASSET_MEDIA_TYPE_MISMATCH,
      owner: "user",
      retryable: false,
      mismatches: [expect.objectContaining({ detected })],
    });
    const serialized = JSON.stringify(caught);
    expect(serialized).not.toContain(fixtureDir);
    expect(serialized).not.toContain("extensionless-");
    expect((caught as Error).message).not.toContain("video-element");
    expect((caught as Error).message).not.toContain("audio-element");
    expect((caught as Error).message).not.toContain("image-element");
  });

  // fails without the fix: it failed as "audio under video", so an export with an audio-only .mov placed as a video
  // failed though its preview played the sound.
  it("takes a video with no picture out of the video list and keeps its sound", async () => {
    const assets = composition({
      videoSrc: "extensionless-audio",
      audioSrc: "extensionless-audio",
    });
    await expect(
      preflightCompositionAssetMediaTypes({ projectDir, compiledDir, composition: assets }),
    ).resolves.toBeUndefined();
    expect(assets.videos).toEqual([]);
    expect(assets.audios.map((audio) => audio.id)).toEqual(["audio-element"]);
  });

  // fails without the fix: "video under audio" stopped the whole export, though the clip only has nothing to play.
  it("takes a video with no sound out of the audio list and keeps its picture", async () => {
    const assets = composition({
      videoSrc: "extensionless-video",
      audioSrc: "extensionless-video",
    });
    const warn = vi.fn();
    await preflightCompositionAssetMediaTypes({
      ...{ projectDir, compiledDir, composition: assets },
      scriptsHaveRun: { log: { ...defaultLogger, warn } },
    });
    expect(warn.mock.calls).toEqual([[expect.stringContaining('"audio-element" plays nothing')]]);
    expect(assets.audios).toEqual([]);
    expect(assets.videos.map((video) => video.id)).toEqual(["video-element"]);
  });

  // Guards ordinary silent b-roll against a warning that names an element the page does not have.
  it("drops an unmuted video's own silent track without a warning", async () => {
    const assets = composition({ audioSrc: "extensionless-video" });
    assets.audios = assets.audios.map((audio) => ({ ...audio, type: "video" as const }));
    const warn = vi.fn();
    await preflightCompositionAssetMediaTypes({
      ...{ projectDir, compiledDir, composition: assets },
      scriptsHaveRun: { log: { ...defaultLogger, warn } },
    });
    expect([assets.audios, warn.mock.calls]).toEqual([[], []]);
  });

  // Guards a film against losing, unnoticed, a sound that ffmpeg cannot decode.
  it("refuses a video whose sound track cannot be decoded, and takes one with no track", () => {
    const silent = { hasVideoStream: true, hasAudioStream: false, visualKind: "moving" } as const;
    expect(mediaProfileMatchesElementType("audio", silent)).toBe(true);
    expect(mediaProfileMatchesElementType("audio", { ...silent, hasUndecodableAudio: true })).toBe(
      false,
    );
  });

  // Guards a scene's sound against another scene's silent clip under the same id.
  it("keeps a sound whose id a silent clip also has", async () => {
    const assets = composition({ audioSrc: "extensionless-audio" });
    assets.audios = [...assets.audios, ...composition({ audioSrc: "extensionless-video" }).audios];
    await preflightCompositionAssetMediaTypes({
      ...{ projectDir, compiledDir, composition: assets },
      scriptsHaveRun: { log: { ...defaultLogger, warn: vi.fn() } },
    });
    expect(assets.audios.map((audio) => audio.src)).toEqual(["extensionless-audio"]);
  });

  // fails without the fix: the error said how many files were wrong and never which.
  it("names the wrong file to whoever asks, and to nobody who logs the error", async () => {
    const error = await run({ imageSrc: "extensionless-audio" }).catch((e: unknown) => e);
    expect((error as AssetMediaTypeMismatchError).publicMetadata).toEqual({
      mismatchedMediaTypes: [{ expected: "image", detected: "audio" }],
    });
    expect((error as AssetMediaTypeMismatchError).files).toEqual([
      { path: "extensionless-audio", expected: "image", detected: "audio" },
    ]);
    const written = [JSON.stringify(error), inspect(error, { showHidden: true }), String(error)];
    expect(written.join()).not.toContain("extensionless-audio");
  });

  // fails without the fix: a file that is only at its URL was skipped, so neither rule reached it.
  it("holds a file that is only at its URL to the same rules", async () => {
    const at = (name: string, source: string) =>
      new Map([[join(projectDir, name), pathToFileURL(source).href]]);
    const sound = composition({ videoSrc: "far.mp4", audioSrc: "far.mp4" });
    await preflightCompositionAssetMediaTypes({
      ...{ projectDir, compiledDir, composition: sound },
      urlByAbsentLocalPath: at("far.mp4", audioPath),
    });
    expect([sound.videos.length, sound.audios.length]).toEqual([0, 1]);
    const wrong = preflightCompositionAssetMediaTypes({
      ...{ projectDir, compiledDir, composition: composition({ imageSrc: "far.mp4" }) },
      urlByAbsentLocalPath: at("far.mp4", videoPath),
    });
    await expect(wrong).rejects.toMatchObject({
      code: ASSET_MEDIA_TYPE_MISMATCH,
      files: [{ path: "far.mp4", expected: "image", detected: "video" }],
    });
  });

  it("catches the zero-video image-probe shape before extraction", async () => {
    const mismatched = composition({ imageSrc: "extensionless-audio" });
    expect(mismatched.videos).toHaveLength(0);
    await expect(
      preflightCompositionAssetMediaTypes({ projectDir, compiledDir, composition: mismatched }),
    ).rejects.toMatchObject({
      code: ASSET_MEDIA_TYPE_MISMATCH,
      owner: "user",
      retryable: false,
    });
  });

  it("does not relabel deterministic missing or corrupt media as a type mismatch", async () => {
    writeFileSync(join(projectDir, "corrupt-media"), "not a media container");
    await expect(run({ videoSrc: "missing-media" })).resolves.toBeUndefined();
    await expect(run({ imageSrc: "corrupt-media" })).resolves.toBeUndefined();
  });

  // fails without the fix: the probe error was ignored, so the <video> went on to frame extraction.
  it("refuses a PNG cut short under a video element, and leaves it to the image element otherwise", async () => {
    const png = readFileSync(stillPath);
    writeFileSync(join(projectDir, "cut-short.png"), png.subarray(0, png.length - 12));
    await expect(run({ videoSrc: "cut-short.png" })).rejects.toMatchObject({
      code: ASSET_MEDIA_TYPE_MISMATCH,
      mismatches: [expect.objectContaining({ expected: "video", detected: "image" })],
    });
    await expect(run({ imageSrc: "cut-short.png" })).resolves.toBeUndefined();
  });

  // STUDIO-5433. This preflight sees every local media src regardless of its
  // authored timing, so it is the only place a document payload behind a
  // `data-end` video or a `loop`ing audio is caught before frames are captured
  // — for those elements the compiler never resolves a duration, so its own
  // sniff never runs.
  describe("non-media payloads", () => {
    beforeAll(() => {
      writeFileSync(
        join(projectDir, "streamed-preview.html"),
        "<!DOCTYPE html><html><body>not media</body></html>",
      );
      writeFileSync(
        join(projectDir, "brand-mark.svg"),
        '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>',
      );
    });

    it("rejects an HTML payload under a video element", async () => {
      let caught: unknown;
      try {
        await run({ videoSrc: "streamed-preview.html" });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(NotMediaPayloadError);
      expect(caught).toMatchObject({
        code: NOT_MEDIA_PAYLOAD,
        owner: "user",
        retryable: false,
      });
      const message = (caught as Error).message;
      expect(message).not.toContain("streamed-preview.html");
      expect(message).not.toContain(fixtureDir);
      expect(ownerFilesOf(caught)).toEqual(["streamed-preview.html"]);
      expect(inspect(caught)).not.toContain("streamed-preview.html");
    });

    it("reports the document verdict ahead of the type mismatch the same file also produces", async () => {
      // An HTML page under a <video> is both "not media" and "not video". The
      // document verdict is the actionable one; the mismatch is a symptom of it.
      await expect(run({ videoSrc: "streamed-preview.html" })).rejects.toBeInstanceOf(
        NotMediaPayloadError,
      );
    });

    it("leaves an audio source to the mixer's per-element classification", async () => {
      // A bad audio source is non-fatal by existing policy: the render ships
      // without the track and reports `audioError`. Aborting the whole compile
      // here would turn renders that used to succeed into hard failures, so
      // audioMixer classifies it as source/invalid_media/owner:user instead.
      await expect(run({ audioSrc: "streamed-preview.html" })).resolves.toBeUndefined();
    });

    it.each([{ audioSrc: "outside.m3u8" }, { imageSrc: "outside.m3u8" }])(
      "refuses a playlist naming a file outside its folder under any element: %o",
      async (input) => {
        writeFileSync(
          join(projectDir, "outside.m3u8"),
          "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n../../outside.mp4\n#EXT-X-ENDLIST\n",
        );
        await expect(run(input)).rejects.toBeInstanceOf(NotMediaPayloadError);
      },
    );

    it.each([
      ["an option line", "ffconcat version 1.0\nfile clip.mp4\noption safe 0\n"],
      ["an entry that is not there", "ffconcat version 1.0\nfile gone.mp4\n"],
      [
        "a line hidden behind a lone carriage return",
        "ffconcat version 1.0\nfile a.mp4\rfile b.mp4\n",
      ],
    ])("refuses a project playlist with %s", async (_name, list) => {
      writeFileSync(join(projectDir, "a.mp4"), "media");
      writeFileSync(join(projectDir, "b.mp4"), "media");
      writeFileSync(join(projectDir, "list.ffconcat"), list);
      await expect(run({ videoSrc: "list.ffconcat" })).rejects.toBeInstanceOf(NotMediaPayloadError);
    });

    it("keeps a project playlist naming media beside it", async () => {
      writeFileSync(join(projectDir, "a.mp4"), "media");
      writeFileSync(join(projectDir, "list.ffconcat"), "ffconcat version 1.0\nfile a.mp4\n");
      await expect(run({ videoSrc: "list.ffconcat" })).resolves.toBeUndefined();
    });

    it.each(["data:x/../streamed-preview.html", "BLOB:a/../streamed-preview.html"])(
      "sniffs a project file named behind a URL scheme: %s",
      async (videoSrc) => {
        await expect(run({ videoSrc })).rejects.toBeInstanceOf(NotMediaPayloadError);
      },
    );

    it("refuses a manifest as an image source", async () => {
      writeFileSync(
        join(projectDir, "manifest.png"),
        '<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period/></MPD>',
      );
      await expect(run({ imageSrc: "manifest.png" })).rejects.toBeInstanceOf(NotMediaPayloadError);
    });

    it("leaves an SVG image source alone", async () => {
      // ffprobe reads SVG through its svg_pipe demuxer, so an XML body is a
      // legitimate <img> payload and must not be swept up by the sniff.
      await expect(run({ imageSrc: "brand-mark.svg" })).resolves.toBeUndefined();
    });
  });

  it("re-probes a path after its media contents are replaced", async () => {
    const mutablePath = join(projectDir, "mutable-media");
    const signal = new AbortController().signal;
    copyFileSync(stillPath, mutablePath);
    await expect(run({ videoSrc: "mutable-media" }, signal)).rejects.toMatchObject({
      code: ASSET_MEDIA_TYPE_MISMATCH,
      retryable: false,
    });

    copyFileSync(videoPath, mutablePath);
    await expect(run({ videoSrc: "mutable-media" }, signal)).resolves.toBeUndefined();
  });
});

describe("dropMediaOutsideProject", () => {
  const root = mkdtempSync(join(tmpdir(), "hf-media-outside-"));
  const projectDir = join(root, "project");
  const workDir = join(root, "work");
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const keptVideos = (srcs: Record<string, string>, allowOutsideProjectAssets = false) => {
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(join(root, "outside"), { recursive: true });
    writeFileSync(join(root, "outside", "secret.txt"), "secret");
    const video = ([id, src]: [string, string]) => ({
      ...{ id, src, start: 0, end: 1, mediaStart: 0 },
      ...{ loop: false, hasAudio: false },
    });
    const composition = { videos: Object.entries(srcs).map(video), audios: [], images: [] };
    const log = { error() {}, info() {}, debug() {}, warn() {} };
    dropMediaOutsideProject({ projectDir, workDir, composition, log, allowOutsideProjectAssets });
    return composition.videos.map((v) => v.id);
  };

  it.each([false, true])(
    "drops media that names a private project file (outside assets allowed: %s)",
    (allowOutside) => {
      const srcs = {
        git: ".git/clip.mp4",
        app: ".hyperframes/clip.mp4",
        agent: ".claude/clip.mp4",
        ssh: "media/.ssh/clip.mp4",
        key: "media/id_rsa",
        link: "linked.mp4",
        local: "media/clip.mp4",
      };
      for (const src of Object.values(srcs).filter((src) => src !== "linked.mp4")) {
        mkdirSync(dirname(join(projectDir, src)), { recursive: true });
        writeFileSync(join(projectDir, src), "x");
      }
      rmSync(join(projectDir, "linked.mp4"), { force: true });
      symlinkSync(join(projectDir, ".git", "clip.mp4"), join(projectDir, "linked.mp4"));
      expect(keptVideos(srcs, allowOutside)).toEqual(["local"]);
    },
  );

  it("drops a private project file named by a path spelled outside the project", () => {
    for (const rel of [".git/clip.mp4", "media/clip.mp4"]) {
      mkdirSync(dirname(join(projectDir, rel)), { recursive: true });
      writeFileSync(join(projectDir, rel), "x");
    }
    const alias = join(root, "alias");
    rmSync(alias, { force: true });
    symlinkSync(projectDir, alias);
    const srcs: Record<string, string> = {
      link: join(alias, ".git", "clip.mp4"),
      local: join(alias, "media", "clip.mp4"),
    };
    // Another letter case names the same folder only where the volume folds case.
    const upper = join(root, "PROJECT");
    if (existsSync(upper)) srcs.letterCase = join(upper, ".git", "clip.mp4");
    expect(keptVideos(srcs, true)).toEqual(["local"]);
    expect(keptVideos(srcs)).toEqual([]);
  });

  it("drops a URL scheme followed by parent folders, in any letter case", () => {
    const schemes = ["data:", "DATA:", "blob:", "Blob:", "about:", "https:", "HTTP:"];
    const srcs = Object.fromEntries(
      schemes.map((scheme, i) => [`v${i}`, `${scheme}x/../../outside/secret.txt`]),
    );
    expect(keptVideos(srcs)).toEqual([]);
  });

  it("keeps genuine inline, blob and remote media", () => {
    const srcs = {
      data: "data:video/mp4;base64,AAAAIGZ0eXBpc29t",
      long: `data:video/mp4;base64,${"A".repeat(5000)}/${"B".repeat(300)}`,
      blob: "blob:https://studio.example/0f6c9a52-6f1e-4d1e-9a51-2b1f3c4d5e6f",
      remote: "https://media.example.com/clip.mp4",
      local: "clip.mp4",
    };
    expect(keptVideos(srcs)).toEqual(Object.keys(srcs));
  });

  it("keeps long inline media when outside files are allowed, without walking its text as folders", () => {
    // A regression test: each `/` in the base64 text was walked as a folder, and thousands of them overflowed the stack.
    const srcs = { long: `data:video/mp4;base64,${"A/".repeat(20_000)}`, local: "clip.mp4" };
    expect(keptVideos(srcs, true)).toEqual(Object.keys(srcs));
  });
});
