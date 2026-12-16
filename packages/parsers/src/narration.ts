/**
 * The narration manifest at the project root (`NARRATION_FILE`): the script. One entry per voiced
 * line, holding what the line says, in which voice, and the audio clip and caption words that show
 * it. `voiced` records what the line was last voiced from, so a later edit to the text, the voice
 * or the WAV shows up as drift.
 *
 * A voice's length and word timings are not copied here: media-use records them in
 * `audio_meta.json`, keyed by the same line id, and `narrationTimingsOf` reads them.
 */

export const NARRATION_FILE = "narration.json";
/** media-use's record of generated voices: `voices[].{id, path, duration_s, words}`. */
export const AUDIO_META_FILE = "audio_meta.json";
export const NARRATION_VERSION = 1;
export const NARRATION_LINE_ATTR = "data-narration-line";

export interface NarrationWord {
  text: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

export interface NarrationVoiced {
  textHash: string;
  voiceKey: string;
  audioHash: string;
  at?: string;
  [key: string]: unknown;
}

export interface NarrationVoiceSettings {
  provider?: string;
  voice?: string;
  speed?: number;
  lang?: string;
}

export interface NarrationLine extends NarrationVoiceSettings {
  id: string;
  text: string;
  /** Project-relative audio file that speaks the line. */
  audio: string;
  voiced?: NarrationVoiced;
  [key: string]: unknown;
}

/** One line's generated voice, from audio_meta.json: its file, length, and words from its start. */
export interface NarrationTiming {
  path?: string;
  durationSeconds: number;
  words: NarrationWord[];
}

export interface NarrationCaptions {
  /** Project-relative HTML file holding the caption array. */
  file?: string;
  /** The array's name: `script` or `TRANSCRIPT`. */
  array?: string;
  [key: string]: unknown;
}

export interface NarrationManifest {
  version: number;
  defaults?: NarrationVoiceSettings & Record<string, unknown>;
  captions?: NarrationCaptions;
  lines: NarrationLine[];
  [key: string]: unknown;
}

export type NarrationParseResult =
  | { ok: true; manifest: NarrationManifest }
  | { ok: false; problems: string[] };

const LINE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

function voicedProblems(voiced: unknown, where: string): string[] {
  if (voiced === undefined) return [];
  if (!isRecord(voiced)) return [`${where}.voiced must be an object`];
  return ["textHash", "voiceKey", "audioHash"]
    .filter((key) => typeof voiced[key] !== "string")
    .map((key) => `${where}.voiced.${key} must be a string`);
}

function idProblems(id: unknown, where: string, seen: Set<string>): string[] {
  if (typeof id !== "string" || !LINE_ID.test(id)) {
    return [`${where}.id must be a plain name such as "l2"`];
  }
  if (seen.has(id)) return [`${where}.id "${id}" is used twice`];
  seen.add(id);
  return [];
}

const optionalString = (value: unknown) => value === undefined || typeof value === "string";

/** Each field check: the field, whether a value passes it, and the problem when it doesn't. */
type FieldCheck = [string, (value: unknown) => boolean, string];

/** The voice settings a line or `defaults` may set. */
const VOICE_FIELDS: FieldCheck[] = [
  ["provider", optionalString, "must be a string"],
  ["voice", optionalString, "must be a string"],
  [
    "speed",
    (value) => value === undefined || (isFiniteNumber(value) && value > 0),
    "must be a positive number",
  ],
  ["lang", optionalString, "must be a string"],
];

const LINE_FIELDS: FieldCheck[] = [
  ["text", (value) => typeof value === "string", "must be a string"],
  [
    "audio",
    (value) => typeof value === "string" && value !== "",
    "must name the line's audio file",
  ],
  ...VOICE_FIELDS,
];

const CAPTION_FIELDS: FieldCheck[] = [
  ["file", optionalString, "must be a string"],
  ["array", optionalString, "must be a string"],
];

function fieldProblems(value: Record<string, unknown>, fields: FieldCheck[], where: string) {
  return fields
    .filter(([key, ok]) => !ok(value[key]))
    .map(([key, , problem]) => `${where}.${key} ${problem}`);
}

function lineProblems(line: unknown, index: number, seen: Set<string>): string[] {
  const where = `lines[${index}]`;
  if (!isRecord(line)) return [`${where} must be an object`];
  return [
    ...idProblems(line.id, where, seen),
    ...fieldProblems(line, LINE_FIELDS, where),
    ...voicedProblems(line.voiced, where),
  ];
}

/** Problems with an optional object section (`defaults`, `captions`) and its known fields. */
function sectionProblems(value: unknown, name: string, fields: FieldCheck[]): string[] {
  if (value === undefined) return [];
  if (!isRecord(value)) return [`${name} must be an object`];
  return fieldProblems(value, fields, name);
}

/** Every problem that keeps `value` from being a narration manifest; empty when it is one. */
export function narrationManifestProblems(value: unknown): string[] {
  if (!isRecord(value)) return ["the manifest must be a JSON object"];
  const problems: string[] = [];
  if (value.version !== NARRATION_VERSION) {
    problems.push(`version must be ${NARRATION_VERSION}`);
  }
  problems.push(...sectionProblems(value.defaults, "defaults", VOICE_FIELDS));
  problems.push(...sectionProblems(value.captions, "captions", CAPTION_FIELDS));
  if (!Array.isArray(value.lines)) return [...problems, "lines must be an array"];
  const seen = new Set<string>();
  return [...problems, ...value.lines.flatMap((line, index) => lineProblems(line, index, seen))];
}

/** JSON.parse that accepts a leading byte-order mark, as some editors save one. */
const parseJson = (text: string): unknown => JSON.parse(text.replace(/^\uFEFF/, ""));

export function parseNarrationManifest(text: string): NarrationParseResult {
  let value: unknown;
  try {
    value = parseJson(text);
  } catch (error) {
    return { ok: false, problems: [`not valid JSON: ${(error as Error).message}`] };
  }
  const problems = narrationManifestProblems(value);
  return problems.length > 0
    ? { ok: false, problems }
    : { ok: true, manifest: value as NarrationManifest };
}

const isWord = (value: unknown): value is NarrationWord =>
  isRecord(value) &&
  typeof value.text === "string" &&
  isFiniteNumber(value.start) &&
  isFiniteNumber(value.end) &&
  value.end >= value.start;

/**
 * Each line's generated voice from audio_meta.json's text, by line id. A voice entry without an id
 * or a length is left out, and so is a malformed word. Returns null when the text isn't JSON or has
 * no `voices` list, so a caller can tell "no timings" from "no voice for this line".
 */
export function narrationTimingsOf(text: string): Map<string, NarrationTiming> | null {
  let value: unknown;
  try {
    value = parseJson(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || !Array.isArray(value.voices)) return null;
  const timings = new Map<string, NarrationTiming>();
  for (const voice of value.voices) {
    if (!isRecord(voice) || voice.id === undefined || voice.id === null) continue;
    if (!isFiniteNumber(voice.duration_s) || voice.duration_s < 0) continue;
    const words = Array.isArray(voice.words) ? voice.words.filter(isWord) : [];
    timings.set(String(voice.id), {
      ...(typeof voice.path === "string" ? { path: voice.path } : {}),
      durationSeconds: voice.duration_s,
      words: words.map(({ text: said, start, end }) => ({ text: said, start, end })),
    });
  }
  return timings;
}

/** Two-space JSON with a final newline; keys keep the order they were parsed or set in. */
export function serializeNarrationManifest(manifest: NarrationManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function findNarrationLine(
  manifest: NarrationManifest,
  id: string,
): NarrationLine | undefined {
  return manifest.lines.find((line) => line.id === id);
}

/** A line's own voice settings over the manifest defaults. */
export function narrationVoiceOf(
  line: NarrationVoiceSettings,
  defaults: NarrationVoiceSettings = {},
): Required<NarrationVoiceSettings> {
  return {
    provider: line.provider ?? defaults.provider ?? "kokoro",
    voice: line.voice ?? defaults.voice ?? "",
    speed: line.speed ?? defaults.speed ?? 1,
    lang: line.lang ?? defaults.lang ?? "",
  };
}

/** The voice a line is spoken in, as one comparable string: `provider:voice:speed:lang`. */
export function narrationVoiceKey(
  line: NarrationVoiceSettings,
  defaults: NarrationVoiceSettings = {},
): string {
  const voice = narrationVoiceOf(line, defaults);
  return [voice.provider, voice.voice, voice.speed, voice.lang].join(":");
}

export const NARRATION_CAPTION_EPS = 0.1;

export interface NarrationClipWindow {
  start: number;
  end: number;
  /** When the clip's voice says each word, on the same clock; empty when unknown. */
  said: ReadonlyArray<number>;
}

/**
 * The clip (index, or -1) an untagged caption word at `at` belongs to. Where two windows meet: the
 * clip whose voice says a word nearest to it, or the later one when either has no timings.
 */
export function narrationClipOfWord(at: number, clips: ReadonlyArray<NarrationClipWindow>): number {
  const near = clips.flatMap((clip, index) =>
    at >= clip.start - NARRATION_CAPTION_EPS && at < clip.end ? [index] : [],
  );
  if (near.length < 2) return near[0] ?? -1;
  const start = (index: number) => clips[index]!.start;
  if (near.some((index) => clips[index]!.said.length === 0))
    return near.reduce((later, index) => (start(index) > start(later) ? index : later));
  const distance = (index: number) =>
    Math.min(...clips[index]!.said.map((when) => Math.abs(when - at)));
  return near.reduce((best, index) => (distance(index) < distance(best) ? index : best));
}

/**
 * The text as it is hashed: NFC-normalised with whitespace collapsed, so a reflowed line, or the
 * same accent typed another way, is not a changed line.
 */
export function normalizeNarrationText(text: string): string {
  return text.normalize("NFC").replace(/\s+/g, " ").trim();
}

/**
 * Words for comparing what a caption shows with what a line says: lower case, no punctuation.
 * Text is NFC-normalised and curly apostrophes become straight ones, so `It’s` matches `It's` and a
 * decomposed `café` matches a composed one; combining marks are kept, so Devanagari and Thai words
 * stay whole.
 */
export function narrationComparableWords(text: string): string[] {
  return text
    .normalize("NFC")
    .replace(/[\u2018\u2019]/g, "'")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s'-]/gu, " ")
    .split(/\s+/)
    .map(trimQuotesAndDashes)
    .filter(Boolean);
}

function trimQuotesAndDashes(word: string): string {
  const edge = (char: string | undefined) => char === "'" || char === "-";
  let start = 0;
  let end = word.length;
  while (start < end && edge(word[start])) start++;
  while (end > start && edge(word[end - 1])) end--;
  return word.slice(start, end);
}
