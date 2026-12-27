#!/usr/bin/env node

import "./lib/windows-exe-search.mjs";
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import {
  closeSync,
  fstatSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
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
  const audioOnly = args.out && isAudioOnly(args.out);
  const recording = probe ? await readRecording(inputPath, audioOnly) : undefined;
  const { duration: totalSeconds, segments } = compileCutPlan(transcript, {
    audioOnly,
    recording,
    remove: args.remove,
    removeWords: args["remove-words"],
    removeFillers: args["remove-fillers"],
    cutSilence: args["cut-silence"],
    keep: args.keep,
  });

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
function isAudioOnly(filePath) {
  return [".wav", ".mp3", ".m4a", ".aac", ".flac"].includes(extname(filePath).toLowerCase());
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

// ffprobe can report just the bytes already copied. Walk the RIFF chunks
// without loading the audio or assuming a fixed header size.
function missingWavBytes(filePath) {
  const fd = openSync(filePath, "r");
  try {
    const head = Buffer.alloc(12);
    if (
      readSync(fd, head, 0, 12, 0) !== 12 ||
      head.toString("latin1", 0, 4) !== "RIFF" ||
      head.toString("latin1", 8) !== "WAVE"
    )
      return 0;
    const length = fstatSync(fd).size;
    let offset = 12;
    while (offset + 8 <= length) {
      if (readSync(fd, head, 0, 8, offset) !== 8) throw new Error("could not read WAV chunk");
      const size = head.readUInt32LE(4);
      offset += 8;
      if (head.toString("latin1", 0, 4) === "data") {
        if (size === 0 || size === 0xffffffff) return 0;
        return Math.max(0, size - (length - offset));
      }
      offset += size + (size % 2);
    }
    return 0;
  } finally {
    closeSync(fd);
  }
}

// A Xing or Info frame follows the optional ID3v2 tag and MPEG side information.
function hasMp3FrameCount(filePath) {
  const fd = openSync(filePath, "r");
  try {
    const head = Buffer.alloc(48);
    if (readSync(fd, head, 0, 10, 0) < 10) return false;
    const offset =
      head.toString("ascii", 0, 3) === "ID3"
        ? 10 + head.subarray(6, 10).reduce((size, byte) => size * 128 + (byte & 127), 0)
        : 0;
    const size = readSync(fd, head, 0, head.length, offset);
    const mono = (head[3] & 0xc0) === 0xc0;
    const mpeg1 = (head[1] & 0x18) === 0x18;
    const tag = 4 + (mpeg1 ? (mono ? 17 : 32) : mono ? 9 : 17);
    return (
      size >= tag + 12 &&
      ["Xing", "Info"].includes(head.toString("latin1", tag, tag + 4)) &&
      (head[tag + 7] & 1) !== 0 &&
      head.readUInt32BE(tag + 8) > 0
    );
  } finally {
    closeSync(fd);
  }
}

// ffprobe reports the last readable page even when the final Ogg page is missing.
function hasOggEnd(filePath) {
  const fd = openSync(filePath, "r");
  try {
    const size = fstatSync(fd).size;
    // A page has a 27-byte header and at most 255 segments of 255 bytes each.
    const tail = Buffer.alloc(Math.min(size, 27 + 255 + 255 * 255));
    if (readSync(fd, tail, 0, tail.length, size - tail.length) !== tail.length) return false;
    for (let page = tail.indexOf("OggS"); page >= 0; page = tail.indexOf("OggS", page + 4)) {
      if (page + 27 > tail.length || !(tail[page + 5] & 4)) continue;
      const count = tail[page + 26];
      const lengths = tail.subarray(page + 27, page + 27 + count);
      if (page + 27 + count + lengths.reduce((sum, n) => sum + n, 0) === tail.length) return true;
    }
    return false;
  } finally {
    closeSync(fd);
  }
}

function probeFields(filePath, fields, options = []) {
  return JSON.parse(
    execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        ...selfContainedInput(filePath),
        ...options,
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

// Follow box sizes, never byte patterns inside compressed media.
function fragmentedWithoutLength(filePath) {
  const fd = openSync(filePath, "r");
  try {
    const head = Buffer.alloc(16);
    function find(type, start, end) {
      while (start + 8 <= end && readSync(fd, head, 0, 8, start) === 8) {
        let size = head.readUInt32BE(0) || end - start;
        let bytes = 8;
        if (size === 1) {
          if (readSync(fd, head, 8, 8, start + 8) !== 8) return;
          size = Number(head.readBigUInt64BE(8));
          bytes = 16;
        }
        if (size < bytes || size > end - start) return;
        if (head.toString("ascii", 4, 8) === type) return [start + bytes, start + size];
        start += size;
      }
    }
    const movie = find("moov", 0, fstatSync(fd).size);
    const fragments = movie && find("mvex", ...movie);
    return fragments && !find("mehd", ...fragments);
  } finally {
    closeSync(fd);
  }
}

function warnUnverifiedLength(source) {
  console.error(
    `warning: cannot verify the original length of ${source}. Check that the recording is complete.`,
  );
}

function unverifiedLength(filePath, format) {
  switch (format.format_name) {
    case "mpegts":
      return "MPEG-TS";
    case "aac":
      return "ADTS AAC";
    case "mp3":
      return !hasMp3FrameCount(filePath) && "MP3 without a frame count";
    case "matroska,webm":
      return !(Number(format.duration) > 0) && "live Matroska or WebM";
    case "mov,mp4,m4a,3gp,3g2,mj2":
      return fragmentedWithoutLength(filePath) && "fragmented MP4";
  }
}

function initialPadding(filePath, stream) {
  if (stream.initial_padding != null) return stream.initial_padding;
  if (stream.codec_name !== "opus") return 0;
  // Older ffprobe exposes pre-skip only in bytes 10 and 11 of OpusHead.
  const { streams } = probeFields(filePath, "stream=extradata", [
    "-select_streams",
    String(stream.index),
    "-show_data",
  ]);
  const skip = /00000000: 4f70 7573 4865 6164 [\da-f]{4} ([\da-f]{4})/.exec(streams[0]?.extradata);
  return skip ? Buffer.from(skip[1], "hex").readUInt16LE() : 0;
}

function declaredEnd(stream, format, onlyStream) {
  const tag = stream.tags?.DURATION;
  if (tag && format.format_name === "matroska,webm") {
    const [hours, minutes, seconds] = tag.split(":").map(Number);
    return hours * 3600 + minutes * 60 + seconds;
  }
  if (Number(stream.duration) > 0) {
    return (
      Number(stream.duration) +
      ((Number(stream.start_time) || 0) - (Number(format.start_time) || 0))
    );
  }
  return onlyStream ? Number(format.duration) || 0 : 0;
}

async function readRecording(filePath, audioOnly) {
  const { format, streams } = probeFields(
    filePath,
    "format=format_name,start_time,duration:stream=index,codec_type,codec_name,initial_padding,sample_rate,start_time,duration:stream_tags=duration",
  );
  if (audioOnly && !streams.some((stream) => stream.codec_type === "audio")) return { tracks: [] };
  const unverified = unverifiedLength(filePath, format);
  if (unverified) warnUnverifiedLength(unverified);
  const sourceError =
    format.format_name === "ogg" && !hasOggEnd(filePath) ? "Missing final Ogg page." : undefined;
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
      ...(audioOnly ? ["-vn"] : ["-c:v", "wrapped_avframe", "-fps_mode", "passthrough"]),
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
  let decodeFailed = false;
  createInterface({ input: child.stderr }).on("line", (line) => {
    if (/^(?:\[.*?\] )?\[(?:panic|fatal|error)\]/.test(line)) decodeFailed = true;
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
  const status = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  if (status !== 0 || decodeFailed || ![...frames.values()].some((frame) => frame.end > 0))
    throw new Error(`could not decode recording: ${filePath}`);
  const tracks = Array.from(frames, ([index, frame]) => {
    const stream = streams.find((s) => s.index === selected.get(index));
    if (!stream) throw new Error(`could not identify decoded track: ${filePath}`);
    const audio = stream.codec_type === "audio";
    return {
      audio,
      duration: Math.round(frame.end * frame.tick * 1e6) / 1e6,
      // The fragments present still give an exact end for removing codec padding.
      header:
        unverified && !format.format_name.startsWith("mov,")
          ? 0
          : declaredEnd(stream, format, streams.length === 1),
      frameSeconds: frame.span * frame.tick,
      audioPreroll:
        audio && format.format_name === "matroska,webm"
          ? Math.round((1000 * initialPadding(filePath, stream)) / stream.sample_rate) / 1000
          : 0,
    };
  });
  if (!unverified && tracks.some((track) => !(track.header > 0))) {
    warnUnverifiedLength("a selected track");
  }
  return {
    tracks,
    format: format.format_name,
    start: Number(format.start_time) || 0,
    sourceError,
    missingBytes: format.format_name === "wav" ? missingWavBytes(filePath) : 0,
  };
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
