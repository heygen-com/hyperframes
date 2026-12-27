#!/usr/bin/env node

import "./lib/windows-exe-search.mjs";
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { compileCutPlan } from "./lib/cutlist.mjs";
import {
  assertLiteralMediaPath,
  partsListInput,
  selfContainedInput,
} from "./lib/literal-media-input.mjs";
import { ownFolder } from "./lib/manifest.mjs";
import { fadeFilterFor } from "./lib/transcriptCutFade.mjs";
import { track } from "./lib/telemetry.mjs";
import { terminalText } from "./lib/terminal-text.mjs";

const { values: args } = parseArgs({
  options: {
    input: { type: "string" },
    transcript: { type: "string" },
    remove: { type: "string" },
    "remove-words": { type: "string" },
    "remove-fillers": { type: "string" },
    "cut-silence": { type: "string" },
    keep: { type: "string" },
    copy: { type: "boolean", default: false },
    plan: { type: "boolean", default: false },
    out: { type: "string" },
    json: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
  strict: true,
});

if (args.help) {
  console.log(`media-use transcript-cut — compile transcript edits into video cuts

Usage:
  node transcript-cut.mjs --input in.mp4 --transcript transcript.json --remove "12-15" --out out.mp4

Options:
  --input             Source video/audio file
  --transcript        JSON word transcript, array or { words: [...] }
  --remove            Time ranges to remove, seconds: a-b,c-d
  --remove-words      Word-index ranges to remove: 12-18,40-41
  --remove-fillers    Comma list of filler words to remove
  --cut-silence       Remove inter-word gaps longer than this many seconds
  --keep              Inverse mode: direct kept ranges, mutually exclusive with removal
  --copy              Use stream copy for faster, keyframe-snapped cuts
  --plan              Print kept segments using the recording length when available
  --out               Output file
  --json              Output JSON status
  --help, -h          Show this help`);
  process.exit(0);
}

try {
  await run();
  await track("media_use_transcript_cut", {
    mode: args.plan ? "plan" : "encode",
    remove_fillers: !!args["remove-fillers"],
    cut_silence: !!args["cut-silence"],
    ranges: !!args.remove,
    keep: !!args.keep,
  });
} catch (err) {
  if (args.json) console.log(JSON.stringify({ ok: false, error: err.message }));
  else console.error(`error: ${err.message}`.split("\n").map(terminalText).join("\n"));
  process.exit(1);
}

async function run() {
  if (!args.transcript) throw new Error("--transcript is required");
  const transcript = JSON.parse(readFileSync(resolve(args.transcript), "utf8"));
  if (!args.plan && (!args.input || !args.out))
    throw new Error("--input and --out are required unless --plan is set");
  const inputPath = args.input ? resolve(args.input) : undefined;
  const outPath = args.plan ? undefined : resolve(args.out);
  if (inputPath) assertLiteralMediaPath(inputPath);
  if (outPath) assertLiteralMediaPath(outPath);
  // The last word can end before the recording. A transcript-only plan has no source to probe.
  const probe =
    !args.plan || (inputPath && statSync(inputPath, { throwIfNoEntry: false })?.isFile());
  if (inputPath && !probe)
    console.error("note: --input unavailable. Planning from requested times and transcript only.");
  const audioOnly = args.out && isAudioOnly(args.out, args.copy);
  const recording = probe ? await readRecording(inputPath, audioOnly) : undefined;
  const {
    duration: totalSeconds,
    segments,
    warning,
  } = compileCutPlan(transcript, {
    recording,
    remove: args.remove,
    removeWords: args["remove-words"],
    removeFillers: args["remove-fillers"],
    cutSilence: args["cut-silence"],
    keep: args.keep,
  });

  if (warning) console.error(`warning: ${warning}`);
  if (args.plan) {
    console.log(JSON.stringify(segments));
    return;
  }

  if (segments.length === 0) throw new Error("cut list has no kept segments");
  // An --out inside the project (the folder this runs in) is written only into its real folders.
  const rel = relative(process.cwd(), dirname(outPath));
  const outsideProject = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  if (outsideProject) mkdirSync(dirname(outPath), { recursive: true });
  else ownFolder(process.cwd(), rel);
  const tmpDir = mkdtempSync(join(tmpdir(), "media-use-cut-"));
  // The encode lands in a new private folder beside --out, so nothing already next to it is written through.
  let outDir = null;
  const keptSeconds = sumDurations(segments);

  try {
    // Each part is read back only as the container it was written in: --copy keeps the input's packets as they
    // came, so any other reader could take a part for a list of other files.
    const part = args.copy
      ? copyPart(outPath)
      : isAudioOnly(outPath)
        ? { ext: ".wav", reader: "wav" }
        : { ext: ".mov", reader: "mov" };
    const parts = segments.map((segment, index) => {
      // Intermediates carry PCM audio, not the final codec. Encoding each
      // segment to a lossy codec separately makes the encoder pad every segment
      // with priming silence (~25-35ms for AAC), which concat then bakes in as a
      // gap at each cut -- a defect distinct from, and surviving, the fades
      // below. PCM has no priming, so audio is encoded exactly once, at concat.
      // The video container is .mov, not .mkv: ffmpeg writes Matroska
      // timestamps in whole milliseconds, which moves frames off the source's
      // frame grid, and the concat copy below carries that into the output.
      const out = join(tmpDir, `segment-${String(index).padStart(4, "0")}${part.ext}`);
      // --copy stays fade-free (stream copy cannot filter). A segment's true
      // start/end (index 0's start, the last segment's end) borders nothing
      // kept, so only an interior splice edge gets a ramp.
      const fade = args.copy
        ? null
        : fadeFilterFor(segment.end - segment.start, {
            fadeIn: index > 0,
            fadeOut: index < segments.length - 1,
          });
      cutSegment(inputPath, segment, out, args.copy, fade);
      return out;
    });
    const listPath = join(tmpDir, "list.txt");
    writeFileSync(
      listPath,
      parts.map((part) => `file '${escapeConcatPath(part)}'`).join("\n") + "\n",
    );
    // Encode to a temp beside --out (same extension so ffmpeg picks the right muxer),
    // then atomic-rename so a SIGKILL mid-encode can't leave a truncated outPath.
    outDir = mkdtempSync(join(dirname(outPath), ".media-use-cut-"));
    const tmpOut = join(outDir, `out${extname(outPath) || ".mp4"}`);
    // --copy already produced final-codec segments, so concat can stream-copy.
    // Otherwise the PCM intermediates are encoded here, once, for the whole file.
    const concatCodecs = args.copy
      ? ["-c", "copy"]
      : isAudioOnly(outPath)
        ? encodeArgsFor(extname(outPath).toLowerCase())
        : ["-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"];
    execFileSync(
      "ffmpeg",
      ["-y", ...partsListInput(listPath, part.reader), ...concatCodecs, tmpOut],
      {
        stdio: "ignore",
      },
    );
    renameSync(tmpOut, outPath);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  }

  // Stream copy can only cut on keyframes; on sparse-keyframe footage the snap
  // can silently swallow the whole cut. Compare, then surface the drift in BOTH
  // the stderr warning (human) and the --json result (pipelines).
  let copyDrift = null;
  if (args.copy) {
    const outSeconds = Number(probeFields(outPath, "format=duration").format.duration);
    if (!(outSeconds > 0)) throw new Error(`could not probe duration: ${outPath}`);
    if (Math.abs(outSeconds - keptSeconds) > 1) {
      copyDrift = { produced_s: round3(outSeconds), expected_s: round3(keptSeconds) };
      if (!args.json) {
        console.error(
          `warning: --copy keyframe snapping produced ${round3(outSeconds)}s instead of ${round3(keptSeconds)}s kept; drop --copy for frame-accurate cuts`,
        );
      }
    }
  }

  if (args.json) {
    console.log(
      JSON.stringify({
        ok: true,
        input: inputPath,
        out: outPath,
        segments,
        kept_s: round3(keptSeconds),
        total_s: round3(totalSeconds),
        ...(copyDrift && { copy_drift: copyDrift }),
      }),
    );
    return;
  }

  console.log(
    terminalText(
      `cut ${inputPath} -> ${outPath} (${segments.length} segments, ${fmt(keptSeconds)}s kept of ${fmt(
        totalSeconds,
      )}s)`,
    ),
  );
  console.log("next: resolve --from <that output> --type <type>");
}

function cutSegment(inputPath, segment, outPath, copy, fade) {
  const argv = [
    "-y",
    "-nostdin",
    ...selfContainedInput(inputPath),
    "-ss",
    seekTime(segment.start),
    "-i",
    inputPath,
    "-to",
    seekTime(segment.end - segment.start),
  ];
  if (copy) {
    argv.push("-c", "copy", "-avoid_negative_ts", "make_zero");
  } else if (extname(outPath).toLowerCase() === ".mov") {
    // Concat splices raw segment edges together; without a short ramp the
    // waveform steps discontinuously at every boundary and you hear a click.
    if (fade) argv.push("-af", fade);
    // Video intermediate: keep the picture cheap and the audio uncompressed.
    argv.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-c:a", "pcm_s16le");
    // A keyframe every second. The renderer seeks into this footage, and x264
    // on its own leaves up to 250 frames between keyframes.
    argv.push("-force_key_frames", "expr:gte(t,n_forced)");
    // Constant frame rate from the first frame. Left to itself, ffmpeg 7 starts
    // a range that begins between two source frames one frame late, and .mov
    // rounds that lead-in to the millisecond.
    argv.push("-fps_mode", "cfr");
  } else {
    if (fade) argv.push("-af", fade);
    argv.push("-c:a", "pcm_s16le");
  }
  argv.push(outPath);
  execFileSync("ffmpeg", argv, { stdio: "ignore" });
}

// The reader of a --copy part in --out's own container; a container with no reader listed here is copied as .mov.
function copyPart(outPath) {
  const readers = {
    ".mp4": "mov",
    ".mov": "mov",
    ".m4a": "mov",
    ".3gp": "mov",
    ".mkv": "matroska",
    ".webm": "matroska",
    ".mka": "matroska",
    ".wav": "wav",
    ".flac": "flac",
    ".mp3": "mp3",
    ".aac": "aac",
    ".ogg": "ogg",
    ".oga": "ogg",
    ".opus": "ogg",
    ".ts": "mpegts",
    ".m2ts": "mpegts",
    ".mts": "mpegts",
    ".mpg": "mpeg",
    ".mpeg": "mpeg",
    ".avi": "avi",
    ".flv": "flv",
    ".mxf": "mxf",
    ".asf": "asf",
    ".wmv": "asf",
    ".wma": "asf",
    ".aif": "aiff",
    ".aiff": "aiff",
    ".caf": "caf",
    ".ac3": "ac3",
    ".wv": "wv",
    ".au": "au",
  };
  const ext = extname(outPath).toLowerCase();
  const reader = readers[ext];
  return reader ? { ext, reader } : { ext: ".mov", reader: "mov" };
}

// Codec set per output container. Audio-only outputs must not get the
// video-centric aac/x264 set (aac inside .wav breaks timing entirely).
function isAudioOnly(filePath, copy = false) {
  const ext = extname(filePath).toLowerCase();
  if ([".wav", ".mp3", ".m4a", ".aac", ".flac"].includes(ext)) return true;
  return (
    copy &&
    [".opus", ".oga", ".mka", ".wma", ".aif", ".aiff", ".caf", ".ac3", ".wv", ".au"].includes(ext)
  );
}

function encodeArgsFor(ext) {
  if (ext === ".wav") return ["-c:a", "pcm_s16le"];
  if (ext === ".mp3") return ["-c:a", "libmp3lame", "-q:a", "2"];
  if (ext === ".m4a" || ext === ".aac") return ["-c:a", "aac"];
  if (ext === ".flac") return ["-c:a", "flac"];
  return [
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "18",
    "-c:a",
    "aac",
    "-movflags",
    "+faststart",
  ];
}

function probeFields(filePath, fields) {
  return JSON.parse(
    execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        ...selfContainedInput(filePath),
        "-show_entries",
        fields,
        "-of",
        "json",
        "--",
        filePath,
      ],
      { encoding: "utf8" },
    ),
  );
}

async function readRecording(filePath, audioOnly) {
  let metadata;
  try {
    metadata = probeFields(
      filePath,
      "format=duration,start_time:stream=index,codec_type,start_time,duration",
    );
  } catch (error) {
    if (!args.plan) throw error;
    return { uncertain: true };
  }
  const { format, streams } = metadata;
  if (audioOnly && !streams.some((stream) => stream.codec_type === "audio"))
    throw new Error("recording has no decodable audio");

  // Let ffmpeg select the same tracks as the cut. framecrc streams timestamps
  // and sample counts without buffering the recording or writing another file.
  const child = spawn(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "level+info",
      "-nostats",
      "-hide_banner",
      "-threads",
      "2",
      ...selfContainedInput(filePath),
      "-i",
      filePath,
      "-sn",
      "-dn",
      ...(audioOnly
        ? ["-vn"]
        : ["-c:v", "wrapped_avframe", "-fps_mode", "passthrough", "-enc_time_base:v", "1:1000000"]),
      "-c:a",
      "pcm_s16le",
      "-f",
      "framecrc",
      "-",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  // Use the input IDs ffmpeg actually selected. Output IDs alone start over at zero.
  const selected = new Map();
  let uncertain = false;
  createInterface({ input: child.stderr }).on("line", (line) => {
    const level = /^(?:\[[^\]]+\] )?\[(panic|fatal|error|warning)\]/.exec(line)?.[1];
    if (level && (level !== "warning" || /corrupt input packet|packet corrupt/i.test(line))) {
      uncertain = true;
    }
    const map = /^\[info\]\s+Stream #0:(\d+) -> #0:(\d+)\b/.exec(line);
    if (map) selected.set(Number(map[2]), Number(map[1]));
  });
  const frames = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (line.startsWith("#")) {
      const timeBase = /^#tb (\d+): (\d+)\/(\d+)/.exec(line);
      if (timeBase)
        frames.set(Number(timeBase[1]), {
          tick: Number(timeBase[2]) / Number(timeBase[3]),
          end: 0,
          span: 0,
        });
      return;
    }
    const [index, , pts, span] = line.split(",", 4).map(Number);
    const frame = frames.get(index);
    if (!frame || !Number.isFinite(pts + span)) return;
    frame.end = Math.max(frame.end, pts + span);
    frame.span = Math.max(frame.span, span);
  });
  const status = await new Promise((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });

  let duration = 0;
  let speechEnd;
  for (const [index, frame] of frames) {
    const stream = streams.find((s) => s.index === selected.get(index));
    if (!stream || !frame.end) {
      uncertain = true;
      continue;
    }
    const decoded = Math.round(frame.end * frame.tick * 1e6) / 1e6;
    const span = frame.span * frame.tick;
    const offset = (Number(stream.start_time) || 0) - (Number(format.start_time) || 0);
    const declared = Number(stream.duration) + offset;
    // Use a nearby track end to trim encoder padding. Other tracks may run longer.
    const end =
      declared > 0 && decoded >= declared && decoded - declared <= span ? declared : decoded;
    if (declared > 0 && Math.abs(decoded - declared) > span + 0.1) uncertain = true;
    if (stream.codec_type === "audio") speechEnd = end;
    duration = Math.max(duration, end);
  }
  const reported = Number(format.duration);
  if (reported > 0 && duration > reported + 0.1) uncertain = true;
  return { duration, speechEnd, reported, uncertain: uncertain || status !== 0 || !duration };
}

function escapeConcatPath(filePath) {
  return filePath.replace(/'/g, "'\\''");
}

function sumDurations(segments) {
  return segments.reduce((sum, segment) => sum + (segment.end - segment.start), 0);
}

function fmt(n) {
  return round3(n)
    .toFixed(3)
    .replace(/\.?0+$/, "");
}

// -ss/-to name frames, and ffmpeg's accurate seek drops everything before the
// time it is given: at 30 fps, frame 386 sits at 12.866666 s, and a 3-decimal
// -ss of 12.867 starts that segment on frame 387 instead, leaving the cut a
// frame short from the join on. So the values ffmpeg gets keep frame precision,
// while fmt() above stays at 3 decimals for the times that are only printed.
function seekTime(n) {
  return Number(n).toFixed(6);
}

function round3(n) {
  return Math.round(Number(n) * 1000) / 1000;
}
