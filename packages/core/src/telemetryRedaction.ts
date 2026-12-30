const MAX_TELEMETRY_STRING_LENGTH = 240;

function truncateTelemetryString(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  let end = maxLength - 1;
  if (end > 0 && /[\uD800-\uDBFF]/.test(value[end - 1] ?? "")) end -= 1;
  return `${value.slice(0, end)}…`;
}

/** Strips URL queries and stray signing parameters. Each pattern can start once per run, which keeps it linear. */
export function redactUrlQueryStrings(value: string): string {
  return value
    .replace(/\b(https?:\/\/[^\s?]+)(\?\S*)?/g, (url, beforeQuery: string, query?: string) =>
      query === undefined ? url : `${beforeQuery}?…`,
    )
    .replace(/((?:(?<![\w-])X-(?:Amz|Goog)-[\w-]*|Signature)=)[^&\s]*/gi, "$1…");
}

/**
 * A path segment is defined by what ENDS it, not by an alphabet.
 *
 * `[\w...]` is ASCII-only, so `/数据/客户/秘密视频.mp4` and `/data/客户/secret.mp4`
 * passed through completely unredacted — the generic redactor also feeds CLI
 * telemetry and producer observation messages, where no known-path list is
 * supplied to cover for it. Enumerating Unicode classes instead (`\p{L}\p{N}…`)
 * would work but has to be kept correct for marks, joiners and emoji; a
 * delimiter-based rule is right for every script by construction.
 *
 * Whitespace and quotes end a segment; so do the separators themselves.
 * Space stays excluded for the original reason: including it would let a match
 * run past the path and swallow the prose after it.
 */
const SEGMENT = String.raw`[^\s/\\'"]+`;

/** A folder that another separator follows may hold spaces (`My Drive`, `내 드라이브`, `OneDrive - Contoso`); only
 * the last segment stops at a space, so prose after a path survives. Line breaks still end it. */
const FOLDER = String.raw`${SEGMENT}(?:[^\S\r\n]+(?![A-Za-z]:[\\/])${SEGMENT})*(?=[\\/])`;

/** Same, minus the dot, so a trailing `.ext` can be matched separately. */
const SEGMENT_NODOT = String.raw`[^\s/\\'".]+`;

/**
 * Once a match is established as a path, consume the rest of the token.
 * Windows forbids `?` in a filename, so `video.mov?not-a-query` is not a real
 * query string — but stopping at the `?` would emit the remainder verbatim.
 * Redacting to the next delimiter cannot leak; stopping early can.
 */
const TOKEN_TAIL = String.raw`[^\s'")]*`;

/**
 * Absolute path, any root — NOT an allowlist of roots.
 *
 * The previous version enumerated `/Users`, `/home`, `/opt`, `/tmp`… which
 * meant a project on `/data`, `/Volumes/External`, an NFS mount or any root a
 * user invented reached telemetry verbatim. Two or more segments are required
 * so `N/A` and a `24/1` frame rate — both ordinary in ffprobe stderr — are not
 * mistaken for paths.
 *
 * The lookbehind keeps this off URLs: after `https:` the slash is preceded by
 * `:`, the second by `/`, and the path segment by a word character, so no
 * position inside a URL can start a match. URLs are handled above, where the
 * host is kept and only the query is dropped.
 */
const ABSOLUTE_PATH = new RegExp(
  // A Windows share (`\\server\share`) starts with two separators; the first is taken as its root.
  String.raw`(?<![:\w\p{L}\p{N}\p{M}/\\])(?:[A-Za-z]:|\\(?=\\[^\s\\/]))?(?:[\\/]${FOLDER})+[\\/]${SEGMENT}${TOKEN_TAIL}`,
  "gu",
);

/** `./assets/bgm.mp3`, `../out.wav`, `.\tmp\x` — relative paths leak the same
 *  project structure absolute ones do, and were previously untouched. */
const RELATIVE_PATH = new RegExp(
  String.raw`(?<![\w/\\.])\.{1,2}(?:[\\/]${FOLDER})*[\\/]${SEGMENT}${TOKEN_TAIL}`,
  "g",
);

/**
 * A bare basename with an asset extension. ffprobe reports the input by the
 * name it was given, so a caller that passes a basename (or a path this
 * flattened to its last segment) still names the user's file.
 *
 * The lookbehind excludes a slash so this cannot re-redact the tail of a URL
 * whose host we deliberately keep.
 */
const ASSET_BASENAME =
  /(?<![\w/\\])[^\s/\\'"]+\.(?:mp4|mov|mkv|webm|avi|m4v|mpe?g|ts|mp3|wav|aac|m4a|flac|ogg|opus|png|jpe?g|gif|webp|svg|html?|json|srt|vtt|ass)\b/gi;

/**
 * A relative path with NO `./` prefix — `assets/bgm.mp3`,
 * `customer/acme-secret/video.mp4`. These leak exactly as much as an absolute
 * path and were missed by both rules above: the absolute rule requires a
 * leading slash, and the `./` rule requires the dot.
 *
 * Qualifying needs either two separators or one plus a file extension, so the
 * ordinary non-paths in ffprobe stderr — `N/A`, a `24/1` frame rate,
 * `48000/1001` — do not match. The lookbehind keeps it off URL paths, whose
 * host is deliberately kept.
 */
const BARE_RELATIVE_PATH = new RegExp(
  [
    // Two or more separators: `customer/acme/video.mp4`. No extension needed —
    // that much structure is already a path.
    String.raw`(?<![^\s'\"(=,\[])(?:${SEGMENT}[\\/]){2,}${SEGMENT}${TOKEN_TAIL}`,
    // Spaced folders only before a file name with an extension, so ffprobe's `N/A, … bitrate: N/A` is not a path.
    String.raw`(?<![^\s'\"(=,\[])${SEGMENT}[\\/](?:${FOLDER}[\\/]){1,8}${SEGMENT_NODOT}\.\w{1,8}\b${TOKEN_TAIL}`,
    // One separator, but the last segment carries a file extension:
    // `assets/bgm.mp3`. That segment is dot-free on purpose — SEGMENT includes
    // `.`, so a greedy one swallows the extension this rule needs.
    String.raw`(?<![^\s'\"(=,\[])${SEGMENT}[\\/]${SEGMENT_NODOT}\.\w{1,8}\b${TOKEN_TAIL}`,
  ].join("|"),
  "g",
);

// One or two plain letters ("a", "to") sit inside ordinary words; in any other script they do not.
const TOO_SHORT_TO_REDACT = /^[\x20-\x7e]{0,2}$/;

/** Lower case, one letter at a time so every letter keeps its position (`İ` alone would grow, so it stays). */
function foldCase(value: string): string {
  return value.replace(/\p{Lu}/gu, (letter) => {
    const lower = letter.toLowerCase();
    return lower.length === letter.length ? lower : letter;
  });
}

function replaceIgnoringCase(value: string, literal: string, replacement: string): string {
  const folded = foldCase(value);
  const needle = foldCase(literal);
  const kept: string[] = [];
  let from = 0;
  for (let at = folded.indexOf(needle); at !== -1; at = folded.indexOf(needle, from)) {
    kept.push(value.slice(from, at));
    from = at + needle.length;
  }
  return [...kept, value.slice(from)].join(replacement);
}

/**
 * Redact literal strings — the exact paths a caller KNOWS it passed — before
 * any shape-based rule runs.
 *
 * Shape matching is a net with holes by construction; this is not. When the
 * caller has the path in hand (it built the argv), spell it out rather than
 * hoping a regex recognises it, and take the basename too since ffprobe often
 * reports only that.
 */
export function redactKnownPaths(value: string, paths: readonly string[]): string {
  // Fail soft on a non-string. This sits on an error path, so throwing here
  // converts a reported failure into an unhandled rejection — which is exactly
  // what happened when a caller passed a non-Error rejection's `.message`.
  if (typeof value !== "string") return "";
  const literals = new Set<string>();
  for (const path of paths) {
    if (typeof path !== "string") continue;
    literals.add(path);
    literals.add(path.split(/[\\/]/).pop() ?? "");
  }
  // Longest first across every path given: a short one replaced early strands the rest of a longer one.
  const longestFirst = [...literals]
    .filter((literal) => !TOO_SHORT_TO_REDACT.test(literal))
    .sort((a, b) => b.length - a.length);
  let out = value;
  for (const literal of longestFirst) {
    out = replaceIgnoringCase(out, literal, "[path]");
  }
  return out;
}

function redactFilePaths(value: string): string {
  return (
    value
      .replace(/file:\/\/[^\s'")]+/g, "[file-url]")
      // Relative BEFORE absolute: `./assets/x.mp3` has an absolute-looking tail
      // (`/assets/x.mp3`), so the absolute rule would consume it and leave the
      // leading `.` stranded outside the redaction.
      .replace(RELATIVE_PATH, "[path]")
      // Absolute BEFORE bare-relative: the folders after a space in `/Users/kim/My Drive/x.mp4` look like a bare path
      // on their own, and claiming them first would strand the start of the absolute one.
      .replace(ABSOLUTE_PATH, "[path]")
      .replace(BARE_RELATIVE_PATH, "[path]")
      .replace(ASSET_BASENAME, "[file]")
  );
}

// The path patterns cost up to the square of a run's length. Before any of them runs, input is cut at whitespace so
// no path is split, and a long run keeps only its two ends: its start still names a path, its end what follows.
const MAX_REDACTED_INPUT = 16 * 1024;
const RUN_KEPT = 256;
const LONG_RUN = new RegExp(String.raw`(?<![^\s/\\'"])[^\s/\\'"]{${RUN_KEPT + 1},}`, "g");

function cutAtWhitespace(value: string): string {
  if (value.length <= MAX_REDACTED_INPUT) return value;
  let end = MAX_REDACTED_INPUT;
  while (end >= 0 && !/\s/.test(value.charAt(end))) end--;
  return `${value.slice(0, end + 1)}…`;
}

export const withoutStalledPageCounts = (message: string): string =>
  message.replace(/ ?Page at the stall: .*/g, "");

export function redactTelemetryString(
  value: string,
  maxLength = MAX_TELEMETRY_STRING_LENGTH,
): string {
  const shortRuns = redactUrlQueryStrings(cutAtWhitespace(value)).replace(
    LONG_RUN,
    (run) => `${run.slice(0, RUN_KEPT / 2)}…${run.slice(-RUN_KEPT / 2)}`,
  );
  return truncateTelemetryString(redactFilePaths(shortRuns), maxLength);
}
