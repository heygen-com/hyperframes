import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { concatVideoFiles, getFfmpegBinary, getFfprobeBinary } from "@hyperframes/engine";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createRenderJob } from "../../renderOrchestrator.js";
import { MIN_SEGMENT_FRAMES } from "../segmentPlan.js";
import { runAssembleStage, type AssembleStageInput, type UnjoinedVideo } from "./assembleStage.js";

const room = vi.hoisted(() => ({ bytes: undefined as number | undefined }));
vi.mock("@hyperframes/engine", async (importOriginal) => {
  const real = await importOriginal<typeof import("@hyperframes/engine")>();
  const mp4IndexRoom: typeof real.mp4IndexRoom = (...film) =>
    room.bytes ?? real.mp4IndexRoom(...film);
  return { ...real, mp4IndexRoom };
});

const HAS_FFMPEG = spawnSync(getFfmpegBinary(), ["-version"]).status === 0;
const SEGMENTS = 20;
const SEGMENT_FRAMES = MIN_SEGMENT_FRAMES;
const FRAMES = SEGMENTS * SEGMENT_FRAMES;

function run(binary: string, args: string[]): string {
  const result = spawnSync(binary, args, { encoding: "utf8", maxBuffer: 1 << 26 });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout;
}
const ffmpeg = (...args: string[]) =>
  run(getFfmpegBinary(), ["-nostdin", "-v", "error", "-y", ...args]);

const H264 = ["-c:v", "libx264", "-preset", "ultrafast", "-bf", "2", "-pix_fmt", "yuv420p"];
const HLG = ["-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc"];
const X265 =
  "log-level=error:pools=1:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc:open-gop=0";
const HEVC = ["-c:v", "libx265", "-preset", "ultrafast", "-x265-params", X265, "-tag:v", "hvc1"];
const PRORES = ["-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le"];

const FILMS = [
  { name: "sound", ext: "mp4", encoder: H264, sound: true, fps: { num: 30, den: 1 } },
  { name: "no sound", ext: "mp4", encoder: H264, sound: false, fps: { num: 30, den: 1 } },
  { name: "23.976 fps", ext: "mp4", encoder: H264, sound: true, fps: { num: 24000, den: 1001 } },
  {
    name: "HDR",
    ext: "mp4",
    encoder: [...HEVC, "-pix_fmt", "yuv420p10le", ...HLG],
    sound: true,
    fps: { num: 30, den: 1 },
  },
  { name: "transparent", ext: "mov", encoder: PRORES, sound: true, fps: { num: 30, den: 1 } },
  {
    name: "transparent, no sound",
    ext: "mov",
    encoder: PRORES,
    sound: false,
    fps: { num: 30, den: 1 },
  },
];
type Film = (typeof FILMS)[number];

/** What a player gets: every packet's bytes and times, the streams' own facts, and every decoded frame. */
function streamsOf(path: string) {
  const probe = (...args: string[]) =>
    run(getFfprobeBinary(), ["-v", "error", ...args, "--", path]);
  return {
    packets: probe(
      "-show_data_hash",
      "md5",
      "-show_entries",
      "packet=stream_index,pts,dts,duration,flags,data_hash",
      "-of",
      "csv",
    )
      .split("\n")
      .sort(),
    streams: JSON.parse(
      probe(
        "-show_entries",
        "stream=codec_name,codec_tag_string,pix_fmt,color_space,color_transfer,color_primaries,color_range," +
          "r_frame_rate,avg_frame_rate,time_base,start_time,duration,nb_frames:format=duration,start_time",
        "-of",
        "json",
      ),
    ),
    frames: ffmpeg("-i", path, "-map", "0:v", "-f", "framemd5", "-"),
  };
}

const topBoxes = (path: string) => {
  const file = readFileSync(path);
  const types: string[] = [];
  for (let at = 0; at < file.length; ) {
    types.push(file.toString("latin1", at + 4, at + 8));
    const size = file.readUInt32BE(at);
    at += size === 1 ? Number(file.readBigUInt64BE(at + 8)) : size;
  }
  return types;
};

describe.skipIf(!HAS_FFMPEG)(
  "a film written once from its capture segments",
  { timeout: 60_000 },
  () => {
    let root: string;
    let audio: string;

    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), "hf-one-write-"));
      audio = join(root, "audio.m4a");
      ffmpeg("-f", "lavfi", "-i", "sine=f=330:r=48000:d=26", "-c:a", "aac", "-b:a", "192k", audio);
    });
    afterAll(() => {
      if (root) rmSync(root, { recursive: true, force: true });
    });

    const made = new Map<Film, string[]>();
    /** The film's segments, each from an encoder of its own as the capture writes them, in one ffmpeg run. */
    function segmentsOf(film: Film): string[] {
      const known = made.get(film);
      if (known) return known;
      const dir = mkdtempSync(join(root, "segments-"));
      const paths = Array.from({ length: SEGMENTS }, (_, i) =>
        join(dir, `segment_${String(i).padStart(5, "0")}.${film.ext}`),
      );
      ffmpeg(
        ...["-f", "lavfi", "-i", `testsrc2=s=64x36:r=${film.fps.num}/${film.fps.den}`],
        ...paths.flatMap((path, i) => [
          "-vf",
          `trim=start_frame=${i * SEGMENT_FRAMES}:end_frame=${(i + 1) * SEGMENT_FRAMES},setpts=PTS-STARTPTS`,
          ...["-frames:v", String(SEGMENT_FRAMES), ...film.encoder, "-threads", "1"],
          ...["-video_track_timescale", "90000", path],
        ]),
      );
      made.set(film, paths);
      return paths;
    }

    function prepare(film: Film, id: string): AssembleStageInput & { unjoined: UnjoinedVideo } {
      const dir = join(root, id);
      mkdirSync(dir);
      const segmentPaths = segmentsOf(film);
      const videoOnlyPath = join(dir, `video-only.${film.ext}`);
      const job = createRenderJob({ fps: film.fps, quality: "draft" });
      job.duration = (FRAMES * film.fps.den) / film.fps.num;
      const own = join(dir, "audio.m4a");
      ffmpeg("-i", audio, "-c", "copy", own);
      return {
        job,
        videoOnlyPath,
        audioOutputPath: own,
        outputPath: join(dir, `film.${film.ext}`),
        hasAudio: film.sound,
        ffmpegProcessTimeout: 60_000,
        abortSignal: undefined,
        assertNotAborted: () => {},
        unjoined: {
          segmentPaths,
          frames: FRAMES,
          join: vi.fn(async () => {
            const joined = await concatVideoFiles(segmentPaths, videoOnlyPath);
            if (!joined.success) throw new Error(joined.error);
          }),
        },
      };
    }

    it.each(FILMS)("$name: stream for stream the film that joining first gives", async (film) => {
      const input = prepare(film, film.name.replaceAll(/\W+/g, "-"));
      await runAssembleStage(input);
      expect(input.unjoined.join).not.toHaveBeenCalled();
      expect(existsSync(input.videoOnlyPath)).toBe(false);

      const { unjoined, ...joinedFirst } = input;
      await unjoined.join();
      const before = input.outputPath.replace("film.", "before.");
      await runAssembleStage({ ...joinedFirst, outputPath: before });

      expect(streamsOf(input.outputPath)).toEqual(streamsOf(before));
      if (film.ext === "mp4") {
        const boxes = topBoxes(input.outputPath);
        expect(boxes.indexOf("moov")).toBeLessThan(boxes.indexOf("mdat"));
      }
    });

    it("too little room for the index costs only the way back", async () => {
      const input = prepare(FILMS[0]!, "small-room");
      await runAssembleStage(input);
      const roomy = streamsOf(input.outputPath);
      room.bytes = 600;
      try {
        await runAssembleStage(input);
      } finally {
        room.bytes = undefined;
      }
      expect(input.unjoined.join).toHaveBeenCalledTimes(1);
      expect(streamsOf(input.outputPath)).toEqual(roomy);
    });

    it("a join that fails too leaves no half video behind", async () => {
      const input = prepare(FILMS[0]!, "both-fail");
      const join = async () => {
        writeFileSync(input.videoOnlyPath, "half a video");
        throw new Error("No space left on device");
      };
      const segmentPaths = [`${input.outputPath}.gone.mp4`];
      await expect(
        runAssembleStage({ ...input, unjoined: { segmentPaths, frames: FRAMES, join } }),
      ).rejects.toThrow("No space left on device");
      expect(existsSync(input.videoOnlyPath)).toBe(false);
      expect(existsSync(input.outputPath)).toBe(false);
    });

    it("a segment that can't be read costs only the way back: the film is written from the join", async () => {
      const input = prepare(FILMS[0]!, "way-back");
      const gone = { ...input.unjoined, segmentPaths: [join(root, "way-back", "gone.mp4")] };
      await runAssembleStage({ ...input, unjoined: gone });

      expect(input.unjoined.join).toHaveBeenCalledTimes(1);
      expect(streamsOf(input.outputPath).streams.streams[0].nb_frames).toBe(String(FRAMES));
    });
  },
);
