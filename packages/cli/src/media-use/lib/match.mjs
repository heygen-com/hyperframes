// Shared lexical-matching helpers used by both the assets/ scan (adopt.mjs) and
// the reuse-candidate ranker (candidates.mjs), and the type-equivalence check
// used by resolve.mjs and candidates.mjs. Kept in one place so the icon<->image
// equivalence and the token rules can't drift between the "do" path (resolve)
// and the "look" path (candidates).

// Common filler words that should never, on their own, make two strings match.
const MATCH_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "this",
  "that",
  "your",
  "our",
]);

// A run of Latin letters and digits, or a run of letters of another script ("sfx빗소리" is two words).
const WORD_RE = /(?:[\p{Script=Latin}\p{N}]\p{M}*)+|(?:(?!\p{Script=Latin})\p{L}\p{M}*)+/gu;
// Two characters already make a word in these scripts: 음악, 拍手.
const SHORT_WORD_RE = /^[\p{Script=Hangul}\p{Script=Han}\p{scx=Hiragana}\p{scx=Katakana}]{2}$/u;

// Lowercased word tokens of length >= 3 (2 in Korean, Japanese and Chinese), minus stopwords.
// NFC, since macOS can hand back a file name with its letters decomposed.
export function matchTokens(text) {
  const words = String(text).normalize("NFC").toLowerCase().match(WORD_RE) ?? [];
  return new Set(
    words.filter((t) => (t.length >= 3 || SHORT_WORD_RE.test(t)) && !MATCH_STOPWORDS.has(t)),
  );
}

// Count of shared meaningful word tokens between two strings. 0 = no lexical
// overlap (the candidate ranker still surfaces these, ordered after overlaps).
export function tokenOverlap(a, b) {
  const ta = matchTokens(a);
  const tb = matchTokens(b);
  let n = 0;
  for (const t of ta) if (tb.has(t)) n++;
  return n;
}

// icon, image, and logo are interchangeable: all live in images/, and
// figma-imported brand marks are recorded as type image while agents ask for
// logos as icon or logo.
export function typesMatch(a, b) {
  if (a === b) return true;
  const visual = new Set(["icon", "image", "logo"]);
  return visual.has(a) && visual.has(b);
}

// How well a file found by its name fits `intent`: low confidence unless every word of the intent is in the
// name and the file was not resolved for a different intent.
export function nameMatch(intent, stem, resolvedFor) {
  const wanted = matchTokens(intent);
  const named = matchTokens(stem);
  const shared = [...wanted].filter((token) => named.has(token));
  const otherIntent =
    typeof resolvedFor === "string" &&
    [...matchTokens(resolvedFor)].join(" ") !== [...wanted].join(" ");
  return {
    matched_words: shared,
    intent_words: wanted.size,
    low_confidence: shared.length < wanted.size || otherIntent,
    ...(otherIntent && { resolved_for: resolvedFor }),
  };
}
