import { mkdirSync, statSync, statfsSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import {
  isHttpUrl,
  resolveProjectRelativeSrc,
  runFfmpeg,
  runFfprobe,
  urlInputArgs,
  type AudioElement,
} from "@hyperframes/engine";
import type { ProducerLogger } from "../../logger.js";

/**
 * A larger source keeps its original. Copying reads the whole source file, whatever its sound weighs, and saves about
 * 11 ms a frame: 106 MB took 0.4 s from a cloud disk (0.1 s once in memory), 498 MB 3.7 s (0.3 s), 2 GB 15 s (1.2 s).
 */
export const SOUND_COPY_MAX_SOURCE_BYTES = 100_000_000;
const DEFAULT_TIMEOUT_MS = 2_000;
const FREE_BYTES_LEFT = 512 * 1024 ** 2;
const SAME_TIME_SECONDS = 0.001;
const PROBE_ARGS = [
  ...["-v", "error", "-show_entries"],
  "format=start_time,duration:stream=codec_type,start_time,duration:stream_disposition=attached_pic",
  ...["-of", "json"],
];

interface Probe {
  format?: { start_time?: string; duration?: string };
  streams?: {
    codec_type?: string;
    start_time?: string;
    duration?: string;
    disposition?: { attached_pic?: number };
  }[];
}

/** `HF_SOUND_COPY_TIMEOUT_MS`, read per render; 0 makes no copies. */
function timeoutMs(): number {
  const raw = process.env.HF_SOUND_COPY_TIMEOUT_MS?.trim();
  return raw && /^\d{1,9}$/.test(raw) ? Number(raw) : DEFAULT_TIMEOUT_MS;
}

const probe = async (path: string, signal: AbortSignal): Promise<Probe> =>
  JSON.parse(await runFfprobe(path, PROBE_ARGS, signal));

const hasPicture = ({ streams = [] }: Probe): boolean =>
  streams.some((s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1);

function sameTimes(source: Probe, copy: Probe): boolean {
  const times = ({ format, streams = [] }: Probe) => [
    format?.start_time,
    format?.duration,
    ...streams
      .filter((s) => s.codec_type === "audio")
      .flatMap((s) => [s.start_time ?? "0", s.duration ?? "0"]),
  ];
  const was = times(source);
  const is = times(copy);
  // A missing time is NaN, which is never within the limit: an unsure copy is not used.
  return was.every((time, i) => Math.abs(Number(time) - Number(is[i])) < SAME_TIME_SECONDS);
}

async function copySound(source: string, copy: string, signal: AbortSignal) {
  const stat = statSync(source, { throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  if (stat.size > SOUND_COPY_MAX_SOURCE_BYTES) return null;
  const before = await probe(source, signal);
  if (!hasPicture(before) || !before.streams?.some((s) => s.codec_type === "audio")) return null;
  const dir = join(copy, "..");
  mkdirSync(dir, { recursive: true });
  const disk = statfsSync(dir);
  if (disk.bavail * disk.bsize < stat.size + FREE_BYTES_LEFT) throw new Error("disk is short");
  const result = await runFfmpeg(
    ["-v", "error", ...urlInputArgs(source), "-i", source, "-map", "0:a", "-c", "copy", "-y", copy],
    { signal },
  );
  if (!result.success) throw new Error("ffmpeg could not copy it");
  if (!sameTimes(before, await probe(copy, signal))) throw new Error("its copy has other times");
  return copy;
}

/**
 * Copies the sound out of each video file that an `<audio>` plays, by the source's path. The page seeks its `<audio>` on
 * every frame, and on a video file Chrome then decodes the picture track too. Any doubt keeps the original.
 */
export async function makeSoundCopies(input: {
  audios: readonly Pick<AudioElement, "src" | "type">[];
  projectDir: string;
  workDir: string;
  signal?: AbortSignal;
  log: Pick<ProducerLogger, "info">;
}): Promise<ReadonlyMap<string, string>> {
  const { projectDir, workDir, log } = input;
  const limit = timeoutMs();
  const sources = new Set(
    input.audios
      .filter(({ src, type }) => type === "audio" && !isHttpUrl(src))
      .map(({ src }) =>
        resolve(resolveProjectRelativeSrc(src, projectDir, join(workDir, "compiled"))),
      ),
  );
  const copies = new Map<string, string>();
  if (limit === 0 || sources.size === 0) return copies;
  const tooSlow = AbortSignal.timeout(limit);
  const signal = input.signal ? AbortSignal.any([input.signal, tooSlow]) : tooSlow;
  const reasons = new Set<string>();
  await Promise.all(
    [...sources].map(async (source, i) => {
      try {
        const to = join(workDir, "sound-copies", `${i}${extname(source)}`);
        const copy = await copySound(source, to, signal);
        if (copy) copies.set(source, copy);
      } catch (error) {
        reasons.add(
          tooSlow.aborted
            ? `it took over ${limit} ms`
            : error instanceof Error
              ? error.message
              : String(error),
        );
      }
    }),
  );
  if (reasons.size > 0 && !input.signal?.aborted) {
    log.info(
      `[Render] The page plays a video file's sound from the original: ${[...reasons].join("; ")}`,
    );
  }
  return copies;
}
