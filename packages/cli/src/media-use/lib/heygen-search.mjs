import { execFileSync } from "node:child_process";
import {
  heygenAuthHeaders,
  heygenCredential,
  playableSoundRows,
  searchSounds,
} from "../../audio/scripts/lib/heygen.mjs";
import {
  HEYGEN_CLIENT_SOURCE_ARGV,
  noteSignedInSearchFailure,
  reportHeygenFailure,
} from "./heygen-cli.mjs";
import { terminalLines, terminalText } from "./terminal-text.mjs";

/** HeyGen's sound catalog (music, sound effects): the HyperFrames sign-in calls it directly, as the audio engine does;
 * the heygen CLI is only the fallback, for no sign-in or a call that failed. */
export async function heygenSounds(query, { type, limit = 5, minScore, onEmpty } = {}) {
  if (heygenCredential()?.headers) {
    try {
      const data = await searchSounds(query, type, heygenAuthHeaders(), { limit, minScore });
      if (data.length > 0) return data;
      onEmpty?.();
      return null;
    } catch (err) {
      noteSignedInSearchFailure(err);
      console.error(
        terminalText(
          `media-use: HeyGen sound search with your sign-in failed (${err.message}); trying the heygen CLI`,
        ),
      );
    }
  }
  const rows = heygenSearch("audio sounds list", query, { type, limit, minScore, onEmpty });
  const playable = rows && playableSoundRows(rows);
  if (rows && !playable.length)
    console.error(
      `media-use: \`heygen audio sounds list\` returned ${rows.length} result(s) with no playable audio_url`,
    );
  return playable?.length ? playable : null;
}

export function heygenSearch(subcommand, query, { type, limit = 5, minScore, onEmpty } = {}) {
  // execFileSync with an argv array (no shell), so query/type/etc. are passed as
  // literal arguments — no quoting tricks, no command injection. subcommand is a
  // hardcoded multi-word string (e.g. "audio sounds list"), split into tokens.
  // Tag the caller via the CLI's allowlisted attribution header (heygen >= v0.3.0).
  const args = [...HEYGEN_CLIENT_SOURCE_ARGV, ...subcommand.split(" "), "--query", query];
  if (type) args.push("--type", type);
  args.push("--limit", String(limit));
  // Server-side score floor. Honored by `audio sounds list`; the `asset search`
  // backend rejects it, so only audio providers pass minScore (see image-provider).
  if (minScore != null) args.push("--min-score", String(minScore));

  let out;
  try {
    out = execFileSync("heygen", args, {
      encoding: "utf8",
      timeout: 15000,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    // Don't swallow a broken command / auth failure as "no results" — that turns
    // a typo or expired key into a silent dead end. Surface it, then give up.
    reportHeygenFailure(err, `heygen ${subcommand}`);
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(out);
  } catch {
    console.error(`media-use: \`heygen ${subcommand}\` returned non-JSON output`);
    return null;
  }
  if (parsed?.error) {
    const e = parsed.error;
    console.error(
      terminalLines(`media-use: \`heygen ${subcommand}\` error: ${e.message ?? JSON.stringify(e)}`),
    );
    return null;
  }

  const data = parsed?.data;
  if (Array.isArray(data) && data.length > 0) return data;
  onEmpty?.();
  return null;
}
