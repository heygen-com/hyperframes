import { mkdirSync, statSync, statfsSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import {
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
/** `data:`, `http:` and the like name no file. A scheme has 2 letters or more: `C:` is a drive. */
const NOT_A_FILE = /^\s*(?!file:)[a-z][a-z0-9+.-]+:/i;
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

/**
 * What became of a render's sound copies, for usage data. `eligible_off`: a copy would have been made, but the caller
 * switched them off. `copied_some`: at least one other file kept its original. No word: no `<audio>` plays a video file.
 */
export type SoundCopyWord =
  | "copied"
  | "copied_some"
  | "eligible_off"
  | "turned_off"
  | "too_slow"
  | "failed"
  | "disk_short"
  | "end_differs"
  | "starts_late"
  | "too_large";

/** Why a file keeps its original. When no file got a copy, the render reports the first of these that applies. */
const REASONS = {
  too_slow: "it took over the time limit (HF_SOUND_COPY_TIMEOUT_MS)",
  failed: "ffmpeg could not copy it",
  disk_short: "disk is short",
  end_differs: "its sound ends at another time than the file",
  starts_late: "its sound starts late",
  too_large: "",
} as const satisfies Partial<Record<SoundCopyWord, string>>;
type Reason = keyof typeof REASONS;
type Outcome = "copied" | "eligible_off" | Reason;

export interface SoundCopies {
  /** The copy to play for each source path. */
  copies: ReadonlyMap<string, string>;
  word?: SoundCopyWord;
}

/** `HF_SOUND_COPY_TIMEOUT_MS`, read per render; 0 makes no copies. It wins over the caller's choice. */
function ownTimeoutMs(): number | undefined {
  const raw = process.env.HF_SOUND_COPY_TIMEOUT_MS?.trim();
  return raw && /^\d{1,9}$/.test(raw) ? Number(raw) : undefined;
}

const probe = async (path: string, signal: AbortSignal): Promise<Probe> =>
  JSON.parse(await runFfprobe(path, PROBE_ARGS, signal));

const hasPicture = ({ streams = [] }: Probe): boolean =>
  streams.some((s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1);

/** The times a file with this sound alone would have. A sound of unknown length is taken to fill the file. */
function soundAlone({ format, streams = [] }: Probe): Probe {
  const sounds = streams.filter((s) => s.codec_type === "audio");
  const lengths = sounds.map((s) => Number(s.duration));
  const known = lengths.every(Number.isFinite);
  return {
    format: { start_time: "0", duration: known ? String(Math.max(...lengths)) : format?.duration },
    streams: sounds.map((s) => ({ ...s, start_time: "0" })),
  };
}

/** A missing time is NaN, which is never within the limit: an unsure copy is not used. */
const isSameTime = (a = "NaN", b = "NaN") => Math.abs(Number(a) - Number(b)) < SAME_TIME_SECONDS;

function otherTimes(source: Probe, copy: Probe): "starts_late" | "end_differs" | undefined {
  const sounds = ({ streams = [] }: Probe) => streams.filter((s) => s.codec_type === "audio");
  const is = sounds(copy);
  if (
    !isSameTime(source.format?.start_time, copy.format?.start_time) ||
    !sounds(source).every((s, i) => isSameTime(s.start_time ?? "0", is[i]?.start_time ?? "0"))
  ) {
    return "starts_late";
  }
  const sameEnd =
    isSameTime(source.format?.duration, copy.format?.duration) &&
    sounds(source).every((s, i) => isSameTime(s.duration ?? "0", is[i]?.duration ?? "0"));
  return sameEnd ? undefined : "end_differs";
}

/** Null when the file has nothing to leave out. */
async function checkSource(
  source: string,
  signal: AbortSignal,
): Promise<{ size: number; times: Probe } | Reason | null> {
  const stat = statSync(source, { throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  if (stat.size > SOUND_COPY_MAX_SOURCE_BYTES) return "too_large";
  const times = await probe(source, signal);
  if (!hasPicture(times) || !times.streams?.some((s) => s.codec_type === "audio")) return null;
  return otherTimes(times, soundAlone(times)) ?? { size: stat.size, times };
}

/** Switched off, it still says what would have happened. */
async function copySound(
  source: string,
  copy: string,
  on: boolean,
  signal: AbortSignal,
): Promise<Outcome | null> {
  const checked = await checkSource(source, signal);
  if (checked === null || typeof checked === "string") return checked;
  if (!on) return "eligible_off";
  const dir = join(copy, "..");
  mkdirSync(dir, { recursive: true });
  const disk = statfsSync(dir);
  if (disk.bavail * disk.bsize < checked.size + FREE_BYTES_LEFT) return "disk_short";
  const result = await runFfmpeg(
    ["-v", "error", ...urlInputArgs(source), "-i", source, "-map", "0:a", "-c", "copy", "-y", copy],
    { signal },
  );
  if (!result.success) return "failed";
  return otherTimes(checked.times, await probe(copy, signal)) ?? "copied";
}

function wordFor(outcomes: ReadonlySet<Outcome>): SoundCopyWord | undefined {
  if (outcomes.has("copied")) return outcomes.size > 1 ? "copied_some" : "copied";
  if (outcomes.has("eligible_off")) return "eligible_off";
  return (Object.keys(REASONS) as Reason[]).find((reason) => outcomes.has(reason));
}

/**
 * Copies the sound out of each video file that an `<audio>` plays, by the source's path. The page seeks its `<audio>` on
 * every frame, and on a video file Chrome then decodes the picture track too. Any doubt keeps the original.
 */
export async function makeSoundCopies(input: {
  audios: readonly Pick<AudioElement, "src" | "type">[];
  /** Absent makes no copies and reports nothing. */
  on: boolean | undefined;
  projectDir: string;
  workDir: string;
  signal?: AbortSignal;
  log: Pick<ProducerLogger, "info">;
}): Promise<SoundCopies> {
  const { projectDir, workDir, log } = input;
  const copies = new Map<string, string>();
  const own = ownTimeoutMs();
  const on = own === undefined ? input.on : own > 0;
  if (on === undefined) return { copies };
  const sources = new Set(
    input.audios
      .filter(({ src, type }) => type === "audio" && !NOT_A_FILE.test(src))
      .map(({ src }) =>
        resolve(resolveProjectRelativeSrc(src, projectDir, join(workDir, "compiled"))),
      ),
  );
  if (sources.size === 0) return { copies };
  if (own === 0) return { copies, word: "turned_off" };
  const tooSlow = AbortSignal.timeout(own ?? DEFAULT_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, tooSlow]) : tooSlow;
  const outcomes = new Set<Outcome>();
  await Promise.all(
    [...sources].map(async (source, i) => {
      const to = join(workDir, "sound-copies", `${i}${extname(source)}`);
      const outcome = await copySound(source, to, on, signal).catch(() => "failed" as const);
      if (outcome === "copied") copies.set(source, to);
      if (outcome) outcomes.add(outcome === "failed" && tooSlow.aborted ? "too_slow" : outcome);
    }),
  );
  if (input.signal?.aborted) return { copies };
  const reasons = (Object.keys(REASONS) as Reason[]).filter((r) => outcomes.has(r) && REASONS[r]);
  if (on && reasons.length > 0) {
    log.info(
      `[Render] The page plays a video file's sound from the original: ${reasons.map((r) => REASONS[r]).join("; ")}`,
    );
  }
  return { copies, word: wordFor(outcomes) };
}
