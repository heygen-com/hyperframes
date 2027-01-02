import { outputConflict } from "@hyperframes/core/file-id";
import { readFileSync, readdirSync } from "node:fs";
import { isJavaScriptType } from "@hyperframes/core/compiler";
import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { readJsonFileText } from "../utils/jsonFlag.js";
import { basename, extname, join, relative, sep } from "node:path";
import { parseExpressionAt, tokenizer } from "acorn";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import { parseFragment, Tokenizer, type DefaultTreeAdapterMap, type Token } from "parse5";

export interface Word {
  /** Stable identifier for referencing this word in overrides and compositions.
   *  Assigned during normalization as `w{index}`. Optional for backwards compat
   *  with existing transcript.json files that predate this field. */
  id?: string;
  text: string;
  start: number;
  end: number;
}

export interface MissingWordIds {
  source: string;
  ids: Map<number, string>;
}

export interface Cue {
  text: string;
  start: number;
  end: number;
}

export interface WordsToCuesOptions {
  /** Width budget per cue, in columns: a Hangul, Han or kana character takes two. Default 42. */
  maxChars?: number;
  maxGap?: number;
  /** Treat each entry as a finished cue (skip word-level grouping). Defaults to
   *  auto-detection: true when any entry contains internal whitespace. */
  preGrouped?: boolean;
}

// ---------------------------------------------------------------------------
// Format detection + parsing
// ---------------------------------------------------------------------------

export type TranscriptFormat = "whisper-cpp" | "openai" | "srt" | "vtt" | "words-json";

/**
 * Detect the format of a transcript file from its extension and content.
 */
export function detectFormat(filePath: string): TranscriptFormat {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".srt") return "srt";
  if (ext === ".vtt") return "vtt";
  if (ext === ".json") return detectJsonFormat(parseWhisperJson(readJsonFileText(filePath)));
  throw new Error(`Unsupported transcript file extension: ${ext}. Use .json, .srt, or .vtt`);
}

function detectJsonFormat(raw: unknown): TranscriptFormat {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (obj.transcription && Array.isArray(obj.transcription)) return "whisper-cpp";
    if (obj.words && Array.isArray(obj.words)) return "openai";
  }
  if (
    Array.isArray(raw) &&
    raw.slice(0, 1).every((w) => w?.text !== undefined && w?.start !== undefined)
  ) {
    return "words-json";
  }
  throw new Error(
    "Unrecognized JSON transcript format. Expected whisper.cpp (transcription[]), " +
      "OpenAI API (words[]), or normalized ([{text, start, end}]).",
  );
}

// ---------------------------------------------------------------------------
// Parsers
// ---------------------------------------------------------------------------

/**
 * Distribute timestamps evenly across zero-duration word clusters.
 * Whisper sometimes assigns identical start/end to sequences of words,
 * making karaoke highlights flash through them instantly.
 *
 * Also handles malformed timestamps where start > end — these are treated
 * the same as zero-duration and get interpolated from surrounding words.
 */
function interpolateZeroDuration(words: Word[]): void {
  for (let i = 0; i < words.length; i++) {
    const wi = words[i];
    if (!wi || wi.start < wi.end) continue;
    let j = i;
    while (j < words.length) {
      const wj = words[j];
      if (!wj || wj.start < wj.end) break;
      j++;
    }
    const clusterLen = j - i;
    const prev = i > 0 ? words[i - 1] : undefined;
    const prevEnd = prev ? prev.end : wi.start;
    const nextWord = j < words.length ? words[j] : undefined;
    const nextStart = nextWord ? nextWord.start : prevEnd + clusterLen * 0.3;
    const span = nextStart - prevEnd;
    const perWord = span / clusterLen;
    for (let k = i; k < j; k++) {
      const wk = words[k];
      if (!wk) continue;
      wk.start = round3(prevEnd + (k - i) * perWord);
      wk.end = round3(prevEnd + (k - i + 1) * perWord);
    }
    i = j - 1;
  }
}

const TRAILING_PUNCTUATION = /^[.,!?;:'")\]}>…–—¡¿\-，。！？、；：」』）】》〉]+$/;

function crossesCjkBoundary(left: string, right: string): boolean {
  return ENDS_WITH_CJK.test(left) || STARTS_WITH_CJK.test(right);
}

/**
 * Whether a token extends the previous word: a sub-word continuation, trailing
 * punctuation, or a contraction suffix. Whisper marks word boundaries with a
 * leading space, except in CJK, where no token has one: there each token is
 * its own word.
 */
function continuesWord(previous: string, rawText: string, text: string): boolean {
  return (
    TRAILING_PUNCTUATION.test(text) ||
    /^'(t|m|s|ve|re|ll|d)$/i.test(text) ||
    (!rawText.startsWith(" ") && !crossesCjkBoundary(previous, text))
  );
}

/** Whether a spaced token starts the word that the next token finishes, as in ` "` + `hello`. */
function opensNextWord(rawText: string, nextRawText: string): boolean {
  const nextText = nextRawText.trim();
  return (
    rawText.startsWith(" ") &&
    nextText !== "" &&
    !TRAILING_PUNCTUATION.test(nextText) &&
    continuesWord(rawText.trim(), nextRawText, nextText)
  );
}

function isNonSpeechToken(text: string): boolean {
  return !text || text.startsWith("[_") || text.startsWith("[BLANK");
}

function parseWhisperCpp(data: Record<string, unknown>): Word[] {
  const words: Word[] = [];
  const transcription = data.transcription as Array<{
    text?: string;
    offsets?: { from?: number; to?: number };
    tokens?: Array<{
      text?: string;
      offsets?: { from?: number; to?: number };
    }>;
  }>;

  // whisper-cli --output-json gives each segment a time range but no word boundaries.
  if (transcription.every((seg) => seg.tokens === undefined)) {
    for (const seg of transcription) {
      const text = seg.text?.trim() ?? "";
      const { from, to } = seg.offsets ?? {};
      if (isNonSpeechToken(text) || typeof from !== "number" || typeof to !== "number") continue;
      if (from < 0 || to <= from || !Number.isFinite(to)) continue;
      words.push({ text, start: round3(from / 1000), end: round3(to / 1000) });
    }
    return words;
  }

  for (const seg of transcription) {
    const tokens = (seg.tokens ?? []).filter((t) => !isNonSpeechToken((t.text ?? "").trim()));
    for (const [index, token] of tokens.entries()) {
      const rawText = token.text ?? "";
      const text = rawText.trim();
      const lastWord = words[words.length - 1];
      if (
        lastWord &&
        !opensNextWord(rawText, tokens[index + 1]?.text ?? "") &&
        continuesWord(lastWord.text, rawText, text)
      ) {
        lastWord.text += text;
        lastWord.end = round3((token.offsets?.to ?? 0) / 1000);
        continue;
      }

      words.push({
        text,
        start: round3((token.offsets?.from ?? 0) / 1000),
        end: round3((token.offsets?.to ?? 0) / 1000),
      });
    }
  }

  interpolateZeroDuration(words);

  return words;
}

function parseOpenAI(data: Record<string, unknown>): Word[] {
  const words = (data.words ?? []) as Array<{
    word?: string;
    text?: string;
    start?: number;
    end?: number;
  }>;
  return words
    .map((w) => ({
      text: (w.word ?? w.text ?? "").trim(),
      start: round3(w.start ?? 0),
      end: round3(w.end ?? 0),
    }))
    .filter((w) => w.text.length > 0);
}

function srtCueText(cue: string): string {
  if (!cue.includes("<")) return cue;

  // Keep the original text between markup tokens. SRT preserves entity spelling
  // and an unfinished comparison such as "index<length" at the end of a cue.
  let text = "";
  let offset = 0;
  function skipMarkup({ location }: Token.Token) {
    if (!location) return;
    text += cue.slice(offset, location.startOffset);
    offset = location.endOffset;
  }
  const tokenizer = new Tokenizer(
    { sourceCodeLocationInfo: true },
    {
      onStartTag: skipMarkup,
      onEndTag: skipMarkup,
      onComment: skipMarkup,
      onDoctype: skipMarkup,
      onCharacter() {},
      onWhitespaceCharacter() {},
      onNullCharacter() {},
      onEof() {},
    },
  );
  tokenizer.write(cue, true);
  return text + cue.slice(offset);
}

function stripSrtOverrides(cue: string): string {
  return cue
    .replace(
      /\{(?:\\(?:an[1-9]|[bius][01]|pos\(\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*\)))+\}/g,
      "",
    )
    .trim();
}

function parseSrt(content: string): Word[] {
  // With spaces or tabs between cues the next timestamp can leak into the text.
  // Only split on padding before a complete time range, keeping multiline phrases intact.
  const blocks = content
    .replace(/\r\n?/g, "\n")
    .trim()
    .split(
      /\n\n+|\n[ \t]+\n(?=(?:\d+\n)?\d+:\d+:\d+(?:[,.]\d+)?[ \t]*-->[ \t]*\d+:\d+:\d+(?:[,.]\d+)?(?:[ \t\n]|$))/,
    );
  const words: Word[] = [];

  for (const block of blocks) {
    const lines = block.trim().split("\n");
    // SRT format: index, timestamp line, text lines
    const timeLine = lines.find((l) => l.includes("-->"));
    if (!timeLine) continue;

    const [startStr, endStr] = timeLine.split("-->").map((s) => s.trim());
    if (!startStr || !endStr) continue;

    const written = lines.slice(lines.indexOf(timeLine) + 1).join(" ");
    const cue = srtCueText(written).trim();
    const stripped = stripSrtOverrides(cue);
    const stoodInTheFile = srtCueText(stripSrtOverrides(written)).trim() === stripped;
    const createsMarkup = stripSrtOverrides(srtCueText(stripped)) !== stripped;
    const text = stoodInTheFile && !createsMarkup ? stripped : cue;
    if (!text) continue;

    words.push({
      text,
      start: parseSrtTimestamp(startStr),
      end: parseSrtTimestamp(endStr),
    });
  }
  return words;
}

function decodeVttText(text: string): string {
  if (!text.includes("&")) return text;
  const { document } = parseHTML("<html><body></body></html>");
  const element = document.createElement("span");
  element.innerHTML = text.replace(/</g, "&lt;");
  return element.textContent ?? "";
}

function parseVtt(content: string): Word[] {
  const body = content.replace(/\r\n?/g, "\n").replace(/^WEBVTT[^\n]*\n/, "");
  function isTimingLine(line: string): boolean {
    const match =
      /^[ \t]*((?:\d{2,}:)?[0-5]\d:[0-5]\d(?:\.\d{3})?)[ \t]+-->[ \t]+((?:\d{2,}:)?[0-5]\d:[0-5]\d(?:\.\d{3})?)(?:[ \t].*)?$/.exec(
        line,
      );
    if (!match || line.indexOf("-->") !== line.lastIndexOf("-->")) return false;
    return parseVttTimestamp(match[2]!) > parseVttTimestamp(match[1]!);
  }
  // Treat padded lines as separators only before a cue, optionally with an identifier.
  const blocks = body
    .trim()
    .split("\n")
    .map((line, index, lines) => {
      if (!/^[ \t]+$/.test(line)) return line;
      const next = lines[index + 1] ?? "";
      const isIdentifier = next.trim() !== "" && !next.includes("-->");
      return isTimingLine(next) || (isIdentifier && isTimingLine(lines[index + 2] ?? ""))
        ? ""
        : line;
    })
    .join("\n")
    .split(/\n\n+/);
  const words: Word[] = [];

  for (const block of blocks) {
    const lines = block.trim().split("\n");
    const timeLine = lines.find((l) => l.includes("-->"));
    if (!timeLine) continue;

    const [startStr, endStr] = timeLine.split("-->").map((s) => s.trim());
    if (!startStr || !endStr) continue;

    const text = lines
      .slice(lines.indexOf(timeLine) + 1)
      .join(" ")
      .replace(/<[^>]+>/g, "") // strip HTML tags
      .trim();
    if (!text) continue;

    words.push({
      text: decodeVttText(text),
      start: parseVttTimestamp(startStr),
      end: parseVttTimestamp(endStr),
    });
  }
  return words;
}

// ---------------------------------------------------------------------------
// Timestamp helpers
// ---------------------------------------------------------------------------

// Treat the digits after the separator as a fraction. A six-digit export can
// otherwise turn 00:00:01,125000 into 126 seconds.
function fractionalSeconds(digits: string): number {
  return Number("0." + digits);
}

/** Parse SRT timestamp: 00:01:23,456 or 00:01:23 → seconds */
function parseSrtTimestamp(ts: string): number {
  const m = ts.match(/(\d+):(\d+):(\d+)(?:[,.](\d+))?/);
  if (!m) return 0;
  return (
    parseInt(m[1]!, 10) * 3600 +
    parseInt(m[2]!, 10) * 60 +
    parseInt(m[3]!, 10) +
    fractionalSeconds(m[4] ?? "0")
  );
}

/** Parse VTT timestamp: 00:01:23.456 or 01:23.456 → seconds */
function parseVttTimestamp(ts: string): number {
  const timestamp = ts.split(/[ \t]+/, 1)[0] ?? "";
  const parts = timestamp.split(":");
  if (parts.length === 3) return parseSrtTimestamp(timestamp);
  // MM:SS.mmm
  if (parts.length === 2) {
    const [min, secMs] = parts;
    const [sec, ms] = (secMs ?? "0.0").split(".");
    return parseInt(min!, 10) * 60 + parseInt(sec!, 10) + fractionalSeconds(ms ?? "0");
  }
  return 0;
}

/** Format SRT timestamp: seconds → 00:01:23,456 */
function formatSrtTimestamp(seconds: number): string {
  const { hours, minutes, wholeSeconds, milliseconds } = timestampParts(seconds);
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(wholeSeconds)},${pad3(milliseconds)}`;
}

/** Format VTT timestamp: seconds → 00:01:23.456 */
function formatVttTimestamp(seconds: number): string {
  const { hours, minutes, wholeSeconds, milliseconds } = timestampParts(seconds);
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(wholeSeconds)}.${pad3(milliseconds)}`;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function timestampParts(seconds: number): {
  hours: number;
  minutes: number;
  wholeSeconds: number;
  milliseconds: number;
} {
  const safeSeconds = Number.isFinite(seconds) ? seconds : 0;
  const totalMs = Math.max(0, Math.round(safeSeconds * 1000));
  const milliseconds = totalMs % 1000;
  const totalSeconds = (totalMs - milliseconds) / 1000;
  const wholeSeconds = totalSeconds % 60;
  const totalMinutes = (totalSeconds - wholeSeconds) / 60;
  const minutes = totalMinutes % 60;
  const hours = (totalMinutes - minutes) / 60;
  return { hours, minutes, wholeSeconds, milliseconds };
}

function pad2(n: number): string {
  return n.toString().padStart(2, "0");
}

function pad3(n: number): string {
  return n.toString().padStart(3, "0");
}

function endsSentence(text: string): boolean {
  return /[.!?。！？][)"'\]}」』）]*$/.test(text);
}

function pushCue(cues: Cue[], cue: Cue | undefined): void {
  if (!cue) return;
  const text = cue.text.trim();
  if (!text) return;
  cues.push({ text, start: round3(cue.start), end: round3(cue.end) });
}

/** Whether `word` should start a new cue rather than extend `current`. */
const EAST_ASIAN_WIDE =
  /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{20000}-\u{3FFFD}]/u;

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += EAST_ASIAN_WIDE.test(ch) ? 2 : 1;
  return width;
}

function breaksCue(
  current: Cue,
  word: Word,
  text: string,
  maxChars: number,
  maxGap: number,
): boolean {
  const nextLength = displayWidth(joinTokens(current.text, text));
  const gap = word.start - current.end;
  const joined = joinTokens(current.text, text);
  const separator = joined.slice(current.text.length, joined.length - text.length);
  const joiningMakesMarkup =
    srtCueText(joined) !== srtCueText(current.text) + separator + srtCueText(text);
  return nextLength > maxChars || gap > maxGap || joiningMakesMarkup;
}

/** Map each entry to its own cue (used when entries are already phrase-level). */
function entriesToCues(words: Word[]): Cue[] {
  const cues: Cue[] = [];
  for (const word of words) {
    pushCue(cues, { text: word.text, start: word.start, end: word.end });
  }
  return cues;
}

// Han, kana and CJK symbols join without spaces. Hangul uses inter-word spaces.
// Match whole code points at the boundary so a token such as 𠮷 keeps its timing
// when the adjacent token starts or ends with Latin text.
const CJK_CHAR = /[\p{Script=Han}　-〿぀-ヿ豈-﫿＀-￯]/u;
const STARTS_WITH_CJK = new RegExp(`^${CJK_CHAR.source}`, "u");
const ENDS_WITH_CJK = new RegExp(`${CJK_CHAR.source}$`, "u");

// Scripts written without inter-word spaces: the CJK ranges above plus Thai,
// Lao, Myanmar and Khmer. Used only to decide whether entries are already
// phrase-level — the whitespace test below cannot answer that for these
// scripts. Hangul is excluded for the same reason as in CJK_CHAR.
const SPACELESS_SCRIPT_CHAR = new RegExp(`${CJK_CHAR.source}|[฀-๿຀-໿က-႟ក-៿]`, "u");

// Whisper emits word-level tokens for spaceless scripts one or two characters
// at a time, while a phrase-level cue runs to several times that. Four is
// comfortably above the token case and below any real caption.
const SPACELESS_PHRASE_MIN_CHARS = 4;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length === 0) return 0;
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/**
 * Whether the entries are already grouped into phrases.
 *
 * Any entry containing internal whitespace is a multi-word phrase, which
 * settles it for space-separated scripts. Chinese, Japanese, Thai and the
 * other spaceless scripts never satisfy that test, so their phrase-level
 * transcripts used to be re-grouped into a single cue covering the whole
 * clip. For those, fall back to entry length instead.
 *
 * The median, rather than `some` or `every`, keeps one long token from
 * declaring word-level input pre-grouped and a couple of short cues (a bare
 * yes or no) from declaring a real transcript word-level.
 */
function inferPreGrouped(words: Word[]): boolean {
  if (words.some((w) => /\s/.test(w.text.trim()))) return true;

  const spaceless = words.filter((w) => SPACELESS_SCRIPT_CHAR.test(w.text));
  if (spaceless.length === 0) return false;

  return (
    median(spaceless.map((w) => Array.from(w.text.trim()).length)) >= SPACELESS_PHRASE_MIN_CHARS
  );
}

/** Join two adjacent tokens, omitting the space across a CJK boundary. */
function joinTokens(left: string, right: string): string {
  return `${left}${crossesCjkBoundary(left, right) ? "" : " "}${right}`;
}

export function wordsToCues(words: Word[], opts: WordsToCuesOptions = {}): Cue[] {
  // Phrase-level transcripts (imported .srt/.vtt cues) must keep their existing
  // cue boundaries — re-grouping would merge distinct captions and lose timing.
  // The caller can force this via `preGrouped`; otherwise infer it from the
  // data — internal whitespace for space-separated scripts, entry length for
  // the scripts that have no inter-word spaces to look for.
  const preGrouped = opts.preGrouped ?? inferPreGrouped(words);
  if (preGrouped) return entriesToCues(words);

  const maxChars = opts.maxChars ?? 42;
  const maxGap = opts.maxGap ?? 0.8;
  const cues: Cue[] = [];
  let current: Cue | undefined;

  const flush = (): void => {
    pushCue(cues, current);
    current = undefined;
  };

  for (const word of words) {
    const text = word.text.trim();
    if (!text) continue;

    if (current && !breaksCue(current, word, text, maxChars, maxGap)) {
      current.text = joinTokens(current.text, text);
      current.end = word.end;
    } else {
      flush();
      current = { text, start: word.start, end: word.end };
    }

    if (endsSentence(text)) flush();
  }

  flush();
  return cues;
}

export function formatSrt(words: Word[], opts?: WordsToCuesOptions): string {
  const cues = wordsToCues(words, opts);
  if (cues.length === 0) return "";

  return (
    cues
      .map(
        (cue, i) =>
          `${i + 1}\n${formatSrtTimestamp(cue.start)} --> ${formatSrtTimestamp(cue.end)}\n${cue.text}`,
      )
      .join("\n\n") + "\n"
  );
}

export function formatVtt(words: Word[], opts?: WordsToCuesOptions): string {
  const cues = wordsToCues(words, opts);
  if (cues.length === 0) return "WEBVTT\n\n";

  return (
    "WEBVTT\n\n" +
    cues
      .map(
        (cue) =>
          `${formatVttTimestamp(cue.start)} --> ${formatVttTimestamp(cue.end)}\n${cue.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}`,
      )
      .join("\n\n") +
    "\n"
  );
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const BARE_NAN_OR_INF_OUTSIDE_STRINGS =
  /"(?:[^"\\]|\\.)*"|-?\b(?:nan(?:\([^)]*\))?|inf(?:inity)?)(?!\w)/gi;

export function parseWhisperJson(text: string): any {
  return JSON.parse(
    text.replace(BARE_NAN_OR_INF_OUTSIDE_STRINGS, (m) => (m.startsWith('"') ? m : "null")),
  );
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

/** A subtitle file as UTF-16LE (with its BOM) or UTF-8; other bytes are refused, not read as U+FFFD. */
function readSubtitleText(filePath: string): string {
  const bytes = readFileSync(filePath);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString("utf16le").slice(1);
  try {
    return STRICT_UTF8.decode(bytes);
  } catch {
    throw new Error(
      `${filePath} is not UTF-8 text. Subtitles saved by older Korean, Japanese or Chinese ` +
        "tools are often CP949 (EUC-KR), Shift_JIS or GBK: convert it to UTF-8 under a new file " +
        `name first, e.g. iconv -f CP949 -t UTF-8 "${filePath}" > <new-file>${extname(filePath)}`,
    );
  }
}

/**
 * Load and normalize a transcript file to a standard word array.
 *
 * Supports:
 * - whisper.cpp JSON (--output-json segments or --output-json-full tokens)
 * - OpenAI Whisper API response (verbose_json with word timestamps)
 * - SRT subtitle files (phrase-level, not word-level)
 * - VTT subtitle files (phrase-level, not word-level)
 * - Pre-normalized JSON array ([{text, start, end}])
 */
export function loadTranscript(
  filePath: string,
  json?: string,
): {
  words: Word[];
  format: TranscriptFormat;
  missingIds?: MissingWordIds;
} {
  const ext = extname(filePath).toLowerCase();

  if (ext === ".srt") {
    const words = parseSrt(readSubtitleText(filePath)).map((w, i) => ({
      ...w,
      id: w.id ?? `w${i}`,
    }));
    return { words, format: "srt" };
  }
  if (ext === ".vtt") {
    const words = parseVtt(readSubtitleText(filePath)).map((w, i) => ({
      ...w,
      id: w.id ?? `w${i}`,
    }));
    return { words, format: "vtt" };
  }
  const content = json ?? readJsonFileText(filePath);

  // JSON formats — parse once, detect, then extract words
  const parsed = parseWhisperJson(content);
  const format = detectJsonFormat(parsed);

  const words: Word[] =
    format === "whisper-cpp"
      ? parseWhisperCpp(parsed)
      : format === "openai"
        ? parseOpenAI(parsed)
        : (parsed as Word[]).map((w) => ({
            id: w.id,
            text: w.text.trim(),
            start: round3(w.start),
            end: round3(w.end),
          }));

  const authoredIds = new Set(format === "words-json" ? words.map((word) => word.id) : []);
  const ids = new Map<number, string>();
  let nextId = words.length;
  for (const [index, word] of words.entries()) {
    if (word.id) continue;
    let id = `w${index}`;
    while (authoredIds.has(id)) id = `w${nextId++}`;
    word.id = id;
    if (format === "words-json") ids.set(index, id);
  }

  if (ids.size) return { words, format, missingIds: { source: content, ids } };
  return { words, format };
}

/** Only splice the assigned IDs. Reserializing the list can round numbers in unrelated fields. */
export function fillWordIds({ source, ids }: MissingWordIds): string {
  const array = parseExpressionAt(source, 0, { ecmaVersion: "latest" });
  if (array.type !== "ArrayExpression") throw new Error("Expected a word list.");
  const parts: string[] = [];
  let at = 0;
  for (const [index, id] of ids) {
    const word = array.elements[index];
    if (word?.type !== "ObjectExpression") throw new Error("Expected a word.");
    const field = word.properties
      .slice()
      .reverse()
      .find((p) => p.type === "Property" && p.key.type === "Literal" && p.key.value === "id");
    const value = field?.type === "Property" ? field.value : undefined;
    if (value && (value.type !== "Literal" || (value.value !== "" && value.value !== null))) {
      throw new Error("Expected a blank word ID.");
    }
    parts.push(
      source.slice(at, value?.start ?? word.start + 1),
      value ? JSON.stringify(id) : `"id":${JSON.stringify(id)},`,
    );
    at = value?.end ?? word.start + 1;
  }
  return parts.join("") + source.slice(at);
}

type CaptionArray = { keyword: "const" | "var"; name: "script" | "TRANSCRIPT" | "WORDS" };
const CAPTION_ARRAYS: CaptionArray[] = [
  { keyword: "const", name: "script" },
  { keyword: "const", name: "TRANSCRIPT" },
  { keyword: "var", name: "WORDS" },
  { keyword: "var", name: "TRANSCRIPT" },
];

type ScriptBlock = { source: string; offset: number; declarations: number[] };
type Span = { start: number; end: number };

function findCaptionArray(
  { source, offset, declarations }: ScriptBlock,
  { keyword, name }: CaptionArray,
): Span | undefined {
  const prefix = `${keyword} ${name} = `;
  const start = declarations.find((pos) => source.startsWith(`${prefix}[`, pos));
  if (start === undefined) return undefined;

  try {
    const array = parseExpressionAt(source, start + prefix.length, { ecmaVersion: "latest" });
    if (array.type !== "ArrayExpression") return undefined;
    const emptyPlaceholder = keyword === "const" && array.elements.length === 0;
    if (!emptyPlaceholder && !isTimedWordList(array)) return undefined;
    const terminator = tokenizer(source.slice(array.end), { ecmaVersion: "latest" }).getToken();
    if (terminator.type.label !== ";") return undefined;
    return { start: offset + array.start, end: offset + array.end };
  } catch {
    return undefined;
  }
}

/** Keep untimed lists such as `const script = ["Intro", "Outro"]` intact on caption import. */
function isTimedWordList(array: { elements: Array<unknown> }): boolean {
  const first = array.elements[0] as
    | { type: string; properties?: Array<{ key?: { name?: string; value?: unknown } }> }
    | null
    | undefined;
  if (first?.type !== "ObjectExpression") return false;
  const keys = new Set(first.properties?.map((p) => p.key?.name ?? p.key?.value));
  return keys.has("start") && keys.has("end");
}

export type CaptionPatch = {
  /** Files whose caption words were replaced, relative to the project folder. */
  filled: string[];
  /** Caption components `transcribe` cannot fill, with why. */
  skipped: { file: string; reason: string }[];
};

/** What to print after a transcript went into a project: the files filled, those skipped, or that there was nothing. */
export function captionPatchLines(
  wordCount: number,
  { filled, skipped }: CaptionPatch,
  verb: "transcribed" | "imported" = "transcribed",
): string[] {
  const lines: string[] = [];
  if (filled.length === 0) {
    lines.push(
      skipped.length > 0
        ? `${verb} ${wordCount} words; no caption component here can be filled automatically: add one that can with hyperframes add caption-<style>`
        : `${verb} ${wordCount} words; no captions composition to fill: add one with hyperframes add caption-<style>`,
    );
  } else {
    lines.push(`filled the words in ${filled.join(", ")} (words already there are replaced)`);
  }
  for (const { file, reason } of skipped)
    lines.push(`not filled: ${file}, ${reason}; write its words by hand`);
  return lines;
}

function durationEdit({ source, offset, declarations }: ScriptBlock, span: Span, words: Word[]) {
  for (const pos of declarations) {
    if (offset + pos >= span.start && offset + pos < span.end) continue;
    const match = /^var DURATION = (\d+(?:\.\d+)?);/.exec(source.slice(pos));
    if (!match?.[1]) continue;
    const lastEnd = Math.ceil(Math.max(...words.map((w) => w.end)));
    if (Number(match[1]) >= lastEnd) return;
    const start = offset + pos + "var DURATION = ".length;
    return { start, end: start + match[1].length, text: String(lastEnd) };
  }
}

function skipReason(source: string): string {
  if (/\bvar W = \[/.test(source)) return "its line layout is written for the demo words";
  if (/\bvar WORDS = \[/.test(source)) return "its words are untimed lines";
  return "it has no word list transcribe can fill";
}

const isCaptionComponent = (file: string, source: string) =>
  basename(file).startsWith("caption-") || source.includes('data-composition-id="caption-');

// A commented copy can be identical to the live list. Keep offsets in the original
// HTML so neither a backup nor a normalized line ending can move the edit.
function scriptBlocks(html: string): ScriptBlock[] {
  const blocks: ScriptBlock[] = [];
  function collect(node: DefaultTreeAdapterMap["node"]) {
    if ("tagName" in node && node.tagName === "script") {
      const getAttribute = (name: string) => node.attrs.find((a) => a.name === name)?.value ?? null;
      const module = getAttribute("type")?.trim().toLowerCase() === "module";
      if (getAttribute("src") !== null || (!module && !isJavaScriptType({ getAttribute }))) return;
      const location = node.sourceCodeLocation;
      if (!location?.startTag || !location.endTag) return;
      const offset = location.startTag.endOffset;
      const source = html.slice(offset, location.endTag.startOffset);
      if (!source.includes(" = [") && !source.includes("var DURATION = ")) return;
      const declarations: number[] = [];
      try {
        for (const token of tokenizer(source, { ecmaVersion: "latest" })) {
          if (token.type.keyword === "const" || token.type.keyword === "var") {
            declarations.push(token.start);
          }
        }
        blocks.push({ source, offset, declarations });
      } catch {
        // Leave an unreadable script intact and keep looking in later scripts.
      }
      return;
    }
    if ("content" in node) collect(node.content);
    if ("childNodes" in node) for (const child of node.childNodes) collect(child);
  }
  collect(parseFragment(html, { sourceCodeLocationInfo: true }));
  return blocks;
}

function captionFiles(dir: string, inputPath?: string): string[] {
  let htmlFiles: string[];
  try {
    htmlFiles = readdirSync(dir, { withFileTypes: true, recursive: true })
      .filter((e) => e.isFile() && e.name.endsWith(".html"))
      .map((e) => join(e.parentPath, e.name));
  } catch {
    return [];
  }

  return inputPath
    ? htmlFiles.filter((file) => !outputConflict(file, [inputPath], "file"))
    : htmlFiles;
}

/** Fills every caption array under `dir` with the transcript and reports what it filled and what it had to skip. */
export function patchCaptionHtml(dir: string, words: Word[], inputPath?: string): CaptionPatch {
  const result: CaptionPatch = { filled: [], skipped: [] };
  if (words.length === 0) return result;

  // Indent to 10 spaces to match typical composition script indentation
  const indent = (json: string) => json.replace(/</g, "\\u003c").replace(/\n/g, "\n          ");
  const wordsJson = indent(JSON.stringify(words, null, 2));
  const timedJson = indent(
    JSON.stringify(
      words.map(({ text, start, end }) => ({ text, start, end })),
      null,
      2,
    ),
  );

  for (const file of captionFiles(dir, inputPath)) {
    const content = readFileSync(file, "utf-8");
    const found = firstCaptionArray(scriptBlocks(content));
    const shown = relative(dir, file).split(sep).join("/");
    if (!found) {
      if (isCaptionComponent(file, content))
        result.skipped.push({ file: shown, reason: skipReason(content) });
      continue;
    }
    const timed = found.target.keyword === "var";
    const edits = [{ ...found.span, text: timed ? timedJson : wordsJson }];
    const duration = timed && durationEdit(found.block, found.span, words);
    if (duration) edits.push(duration);
    let filled = content;
    for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
      filled = filled.slice(0, start) + text + filled.slice(end);
    }
    replaceFileAtomically(file, filled);
    result.filled.push(shown);
  }
  return result;
}

function firstCaptionArray(blocks: ScriptBlock[]) {
  for (const target of CAPTION_ARRAYS) {
    for (const block of blocks) {
      const span = findCaptionArray(block, target);
      if (span) return { target, span, block };
    }
  }
  return undefined;
}
