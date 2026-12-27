import { normalizeWords } from "./words.mjs";

const MIN_SEGMENT_SECONDS = 0.2;
const SILENCE_PAD_SECONDS = 0.15;
const WORD_TIMING_SLACK_SECONDS = 0.1;

export function compileCutList(transcript, opts = {}) {
  return compileCutPlan(transcript, opts).segments;
}

export function compileCutPlan(transcript, opts = {}) {
  const words = normalizeWords(transcript);
  if (opts.keep != null && hasRemovalSource(opts)) {
    throw new Error("--keep is mutually exclusive with removal options");
  }

  const ranges = opts.keep != null ? parseTimeRanges(opts.keep) : null;
  const duration = durationFrom(words, opts, ranges);
  return { duration, segments: keptSegments(words, opts, ranges, duration) };
}

function keptSegments(words, opts, ranges, duration) {
  if (ranges) {
    return finalizeKept(duration != null ? clampRanges(ranges, duration) : ranges);
  }

  if (!duration || !words.some(({ start, end }) => end > start && end > 0)) return [];

  const removals = [
    ...parseTimeRanges(opts.remove),
    ...wordIndexRanges(words, opts.removeWords),
    ...fillerRanges(words, opts.removeFillers),
    ...silenceRanges(words, opts.cutSilence),
  ];
  const mergedRemovals = mergeRanges(clampRanges(removals, duration));
  return finalizeKept(invertRanges(mergedRemovals, duration));
}

function hasRemovalSource(opts) {
  return (
    opts.remove != null ||
    opts.removeWords != null ||
    opts.removeFillers != null ||
    opts.cutSilence != null
  );
}

function recordingDuration(recording, transcriptEnd, audioOnly, ranges) {
  const { tracks, format, start, missingBytes, sourceError } = recording;
  let duration = 0;
  let audio;
  let mismatch;
  for (const track of tracks) {
    if (audioOnly && !track.audio) continue;
    const { duration: decoded, header, frameSeconds, audioPreroll } = track;
    const audioFrame = track.audio ? frameSeconds : 0;
    const pastHeader =
      header > 0 && round6(decoded - header - frameSeconds) > WORD_TIMING_SLACK_SECONDS;
    // Decoding a compressed packet may extend past the declared end of its track.
    const end =
      header > 0 && (pastHeader || decoded - header <= audioFrame)
        ? Math.min(header, decoded)
        : decoded;
    if (track.audio) audio = end;
    duration = Math.max(duration, end);
    let padding = 0;
    if (format === "mp3") padding = Math.max(0, start) + audioFrame;
    if (format === "ogg") padding = audioFrame;
    if (format === "matroska,webm") padding = 0.001 + (audioPreroll ?? 0);
    const truncated = header > 0 && round3(header - padding) > round3(end);
    if ((truncated || pastHeader) && (!mismatch || end < mismatch.end))
      mismatch = { header, end, decoded };
  }
  if (audioOnly && !audio) throw new Error("recording has no decodable audio");
  const shortSpeech = round6(transcriptEnd - (audio ?? duration)) > WORD_TIMING_SLACK_SECONDS;
  const available = Math.min(
    mismatch?.end ?? duration,
    shortSpeech ? (audio ?? duration) : duration,
  );
  const fits = ranges?.length && ranges.every((range) => range.end <= available);
  if ((mismatch || shortSpeech || missingBytes || sourceError) && !fits) {
    const reportedLength = mismatch
      ? `header ${round3(mismatch.header)}s, decoded ${round3(mismatch.decoded)}s`
      : "no longer declared track";
    throw new Error(
      `${shortSpeech ? "speech track" : "recording"} ends at ${round3(available)}s (transcript ${round3(transcriptEnd)}s, ${reportedLength}). ` +
        (missingBytes ? `WAV data is missing ${missingBytes} bytes. ` : "") +
        (sourceError ? sourceError + " " : "") +
        "Check the source or choose --keep ranges within the recording.",
    );
  }
  return duration;
}

function durationFrom(words, opts, ranges) {
  if (opts.recording) {
    const transcriptEnd = words.reduce((end, word) => Math.max(end, word.end), 0);
    return recordingDuration(opts.recording, transcriptEnd, opts.audioOnly, ranges);
  }
  const explicit = Number(opts.duration ?? opts.totalDuration);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  if (ranges) return null;
  const last = words.at(-1);
  return last && Number.isFinite(last.end) && last.end > 0 ? last.end : null;
}

function parseTimeRanges(value) {
  if (value == null || value === false || value === "") return [];
  if (typeof value === "string") {
    return value
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean)
      .map(parseRangeString);
  }
  if (!Array.isArray(value)) throw new Error("range list must be a string or array");
  return value.map((range) => {
    if (Array.isArray(range)) return cleanRange(Number(range[0]), Number(range[1]));
    return cleanRange(Number(range?.start), Number(range?.end));
  });
}

function parseRangeString(value) {
  const match = value.match(/^([0-9]*\.?[0-9]+)\s*-\s*([0-9]*\.?[0-9]+)$/);
  if (!match) throw new Error(`invalid range: ${value}`);
  return cleanRange(Number(match[1]), Number(match[2]));
}

function cleanRange(start, end) {
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    throw new Error("range start/end must be finite numbers");
  }
  if (end < start) throw new Error(`range end ${end} is before start ${start}`);
  return { start, end };
}

function wordIndexRanges(words, value) {
  if (value == null || value === false || value === "") return [];
  const ranges = typeof value === "string" ? value.split(",") : value;
  if (!Array.isArray(ranges)) throw new Error("--remove-words must be a string or array");
  return ranges
    .map((range) => (typeof range === "string" ? range.trim() : range))
    .filter(Boolean)
    .map((range) => {
      const [first, last = first] =
        typeof range === "string" ? range.split("-").map((n) => n.trim()) : range;
      const startIndex = Number(first);
      const endIndex = Number(last);
      if (!Number.isInteger(startIndex) || !Number.isInteger(endIndex)) {
        throw new Error(`invalid word range: ${range}`);
      }
      if (startIndex < 0 || endIndex < startIndex || endIndex >= words.length) {
        throw new Error(`word range out of bounds: ${range}`);
      }
      return { start: words[startIndex].start, end: words[endIndex].end };
    });
}

function fillerRanges(words, value) {
  if (value == null || value === false || value === "") return [];
  const fillers = Array.isArray(value)
    ? value
    : String(value)
        .split(",")
        .map((s) => s.trim());
  // Whisper emits words with attached punctuation and arbitrary case
  // ("UM," / "Um."), so compare bare tokens.
  const phrases = [...new Set(fillers.map(bareText).filter(Boolean))];
  if (phrases.length === 0) return [];
  const spoken = words.map((word) => bareText(word.text));
  return phrases.flatMap((phrase) => phraseRanges(words, spoken, phrase));
}

/** Every run of words that says `phrase`: one word for "um", two for "you know". */
function phraseRanges(words, spoken, phrase) {
  const ranges = [];
  for (let first = 0; first < words.length; first++) {
    let said = spoken[first];
    let last = first;
    while (said && last + 1 < words.length && phrase.startsWith(`${said} `)) {
      last += 1;
      said += ` ${spoken[last]}`;
    }
    if (said === phrase) ranges.push({ start: words[first].start, end: words[last].end });
  }
  return ranges;
}

function bareText(text) {
  return String(text).split(/\s+/).map(bareToken).filter(Boolean).join(" ");
}

function bareToken(text) {
  return String(text)
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

function silenceRanges(words, value) {
  if (value == null || value === false || value === "") return [];
  const threshold = Number(value);
  if (!Number.isFinite(threshold) || threshold <= 0) {
    throw new Error("--cut-silence must be a positive number");
  }
  const ranges = [];
  for (let i = 0; i < words.length - 1; i++) {
    const current = words[i];
    const next = words[i + 1];
    const gap = next.start - current.end;
    if (gap <= threshold) continue;
    const start = current.end + SILENCE_PAD_SECONDS;
    const end = next.start - SILENCE_PAD_SECONDS;
    if (end > start) ranges.push({ start, end });
  }
  return ranges;
}

function clampRanges(ranges, duration) {
  return ranges
    .map((range) => ({
      start: Math.max(0, Math.min(duration, range.start)),
      end: Math.max(0, Math.min(duration, range.end)),
    }))
    .filter((range) => range.end > range.start);
}

function mergeRanges(ranges) {
  const sorted = ranges
    .map((range) => ({ start: round6(range.start), end: round6(range.end) }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const range of sorted) {
    const prev = merged.at(-1);
    if (prev && range.start <= prev.end) {
      prev.end = Math.max(prev.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

function invertRanges(removals, duration) {
  const kept = [];
  let cursor = 0;
  for (const range of removals) {
    if (range.start > cursor) kept.push({ start: cursor, end: range.start });
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < duration) kept.push({ start: cursor, end: duration });
  return kept;
}

// Range bounds are rounded only to shed float noise, never to the millisecond:
// these values become ffmpeg's -ss/-to, where a millisecond is wide enough to
// step a boundary onto the next frame at 29.97/30/60 fps.
function finalizeKept(ranges) {
  return mergeRanges(ranges)
    .map((range) => ({ start: round6(range.start), end: round6(range.end) }))
    .filter((range) => round3(range.end - range.start) >= MIN_SEGMENT_SECONDS);
}

function round6(n) {
  return Math.round(Number(n) * 1e6) / 1e6;
}

function round3(n) {
  return Math.round(Number(n) * 1000) / 1000;
}
