import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const PACKAGES = resolve(import.meta.dirname, "../../../..");
const SCANNED = ["engine/src", "producer/src"];
const TEST_TOOLING = /(\.test\.ts|TestFixtures\.ts|-harness\.ts|-test\.ts|\.d\.ts)$|__test_utils__/;
const LINES_ABOVE_AN_INPUT = 12;

/** The input is composition media, and `urlInputArgs(` is written in the lines above it. */
const SHARED = { carriedBy: "urlInputArgs(" } as const;
/** The input is composition media; `carriedBy` is in the lines above it and `startsAs` is how the file builds it. */
const carried = (carriedBy: string, startsAs: string) => ({ carriedBy, startsAs }) as const;
/** The input is no composition media: a file or pipe the render wrote, or a source ffmpeg generates. */
const own = (what: string) => ({ own: what }) as const;

type Site = ReturnType<typeof carried> | ReturnType<typeof own> | typeof SHARED;

const EXTRACTOR_ARGS = "const args: string[] = urlInputArgs(videoPath);";

/** Every `"-i"` in the engine and the producer, in the order the file has them. */
const INPUT_SITES: Record<string, Site[]> = {
  "engine/src/services/aacEncode.ts": [
    own("the mix the render wrote"),
    own("the mix the render wrote"),
    own("the encoded segments the render joined"),
  ],
  "engine/src/services/audioMixer.ts": [
    own("one loop cycle the render wrote"),
    SHARED,
    own("silence that ffmpeg generates"),
    own("the per-element WAVs the render wrote"),
    own("the per-element WAVs the render wrote"),
    own("the mix the render wrote"),
  ],
  "engine/src/services/chunkEncoder.ts": [
    own("captured frames"),
    own("captured frames"),
    own("the video the render encoded"),
    own("the audio the render encoded"),
    own("the video the render encoded"),
    own("the audio the render encoded"),
    own("the video the render encoded"),
    own("the file the render muxed"),
  ],
  "engine/src/services/chunkStreamingEncoder.ts": [own("the pipe the render writes")],
  "engine/src/services/streamingEncoder.ts": [
    own("the pipe the render writes"),
    own("the pipe the render writes"),
  ],
  "engine/src/services/videoFrameExtractor.ts": [
    carried("...decodeArgs", EXTRACTOR_ARGS),
    SHARED,
    SHARED,
    carried("args.push(", EXTRACTOR_ARGS),
    carried("const inputFrom", "...args,\n              ...inputFrom("),
  ],
  "engine/src/utils/gpuEncoder.ts": [own("a colour that ffmpeg generates")],
  "engine/src/utils/psnr.ts": [own("two captured frames"), own("two captured frames")],
  "engine/src/utils/urlInput.ts": [
    own("a comparison of arguments; nothing is started"),
    own("a comparison of arguments; nothing is started"),
  ],
  "producer/src/services/animatedGifPrep.ts": [SHARED],
  "producer/src/services/distributed/assemble.ts": [own("a chunk the render encoded")],
  "producer/src/services/distributed/audioSidecar.ts": [SHARED],
  "producer/src/services/distributed/chunkAudio.ts": [
    own("a chunk the render encoded"),
    own("a chunk the render encoded"),
    own("the audio the render encoded"),
  ],
  "producer/src/services/heifImagePrep.ts": [SHARED],
  "producer/src/services/render/audioPadTrim.ts": [
    own("the audio the render encoded"),
    own("the mix the render wrote"),
  ],
  "producer/src/services/render/audioTruePeak.ts": [own("the audio the render wrote")],
  "producer/src/services/render/stages/captureHdrResources.ts": [SHARED, SHARED, SHARED],
  "producer/src/services/render/stages/gifEncodeArgs.ts": [
    own("captured frames"),
    own("the palette the render wrote"),
  ],
  "producer/src/services/render/videoSourceDecodeStop.ts": [SHARED],
  "producer/src/utils/audioRegression.ts": [
    own("a rendered file under comparison"),
    own("its stored snapshot"),
  ],
};

/** `runFfprobe` adds the shared arguments itself; these are the files that start ffprobe some other way. */
const FILES_THAT_START_FFPROBE_THEMSELVES: Record<string, string> = {
  "engine/src/utils/ffmpegBinaries.ts": "resolves the binary",
  "engine/src/utils/ffprobe.ts": "runFfprobe, which adds the shared arguments, and a version read",
  "engine/src/utils/urlInput.ts": "builds the shared arguments",
  "producer/src/services/render/audioPadTrim.ts": "runFfprobeJson, for files the render wrote",
};

/** Each call of `runFfprobeJson`, which passes its arguments on as given. */
const FFPROBE_JSON_CALLS: Record<string, string[]> = {
  "producer/src/services/distributed/assemble.ts": ["a chunk the render encoded"],
  "producer/src/services/distributed/chunkAudio.ts": [
    "the audio the render encoded",
    "a chunk the render muxed",
  ],
  "producer/src/services/render/audioPadTrim.ts": [
    "the video the render encoded",
    "the video the render encoded",
  ],
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
    return entry.name.endsWith(".ts") && !TEST_TOOLING.test(path) ? [path] : [];
  });
}

const sources = new Map(
  SCANNED.flatMap((dir) => sourceFiles(join(PACKAGES, dir))).map((path) => [
    relative(PACKAGES, path).replaceAll("\\", "/"),
    readFileSync(path, "utf8"),
  ]),
);

function linesAboveEach(text: string, token: RegExp): string[] {
  const lines = text.split("\n");
  return lines.flatMap((line, at) =>
    Array.from(line.matchAll(token), () =>
      lines.slice(Math.max(0, at - LINES_ABOVE_AN_INPUT), at + 1).join("\n"),
    ),
  );
}

const countsIn = (token: RegExp) =>
  Object.fromEntries(
    [...sources]
      .map(([file, text]) => [file, Array.from(text.matchAll(token)).length] as const)
      .filter(([, count]) => count > 0)
      .sort(([a], [b]) => a.localeCompare(b)),
  );

const listed = (table: Record<string, readonly unknown[]>) =>
  Object.fromEntries(Object.entries(table).map(([file, sites]) => [file, sites.length]));

describe("where ffmpeg and ffprobe are given an input", () => {
  /** Fails when a `"-i"` is added or removed and the list above is not changed with it. */
  it("lists every input argument in the engine and the producer", () => {
    expect(countsIn(/"-i"/g)).toEqual(listed(INPUT_SITES));
  });

  /** Fails when a read of composition media is built without the shared input arguments. */
  it("has the shared input arguments above every input of composition media", () => {
    const missing: string[] = [];
    for (const [file, sites] of Object.entries(INPUT_SITES)) {
      const text = sources.get(file) ?? "";
      const above = linesAboveEach(text, /"-i"/g);
      sites.forEach((site, at) => {
        if ("own" in site) return;
        if (!above[at]?.includes(site.carriedBy))
          missing.push(`${file} #${at + 1}: ${site.carriedBy}`);
        if ("startsAs" in site && !text.includes(site.startsAs))
          missing.push(`${file} #${at + 1}: ${site.startsAs}`);
      });
    }
    expect(missing).toEqual([]);
  });

  /** Fails when a file starts ffprobe by itself, or calls the pass-through probe, without being listed. */
  it("lists every start of ffprobe that does not go through runFfprobe", () => {
    expect(Object.keys(countsIn(/getFfprobeBinary\(/g))).toEqual(
      Object.keys(FILES_THAT_START_FFPROBE_THEMSELVES),
    );
    expect(countsIn(/(?<!function )runFfprobeJson[<(]/g)).toEqual(listed(FFPROBE_JSON_CALLS));
  });
});
