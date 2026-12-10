import type { LintContext, HyperframeLintFinding } from "../context";

// Scripts whose letters join each other: Arabic (Arabic, Persian, Urdu), Syriac, N'Ko, Mongolian.
const JOINED = [
  "\\u0600-\\u06FF",
  "\\u0700-\\u074F",
  "\\u0750-\\u077F",
  "\\u07C0-\\u07FF",
  "\\u08A0-\\u08FF",
  "\\u1800-\\u18AF",
  "\\uFB50-\\uFDFF",
  "\\uFE70-\\uFEFF",
].join("");
const HAS_JOINED_LETTER = new RegExp(`[${JOINED}]`);
// Attributes start after whitespace or "/", which a tag name cannot hold: no two adjacent runs take the same
// character, so a long tag name is scanned once, not once per split point.
const LETTER_PER_ELEMENT = new RegExp(
  `>\\s*[${JOINED}]\\s*</[a-z][\\w-]*>\\s*<[a-z][\\w-]*(?:[\\s/][^>]*)?>\\s*[${JOINED}]\\s*<`,
  "i",
);
const SPLITS_INTO_LETTERS = [
  /\.split\(\s*(["'`])\1\s*\)/,
  /\[\s*\.\.\.\s*[\w.$]*(?:textContent|innerText)\b/,
  /Array\.from\(\s*[\w.$]*(?:textContent|innerText)\b/,
  /SplitText[\s\S]{0,200}?\bchars\b/,
];

export const joinedScriptRules: Array<(ctx: LintContext) => HyperframeLintFinding[]> = [
  ({ source, scripts }) => {
    if (!HAS_JOINED_LETTER.test(source)) return [];
    const writtenPerLetter = LETTER_PER_ELEMENT.test(source);
    const splitByScript = scripts.some((script) =>
      SPLITS_INTO_LETTERS.some((pattern) => pattern.test(script.content)),
    );
    if (!writtenPerLetter && !splitByScript) return [];
    return [
      {
        code: "joined_script_split_by_letter",
        severity: "warning",
        message:
          "Arabic-script text split into one element per letter renders as separate, unjoined letters: " +
          "a browser joins letters only within one run of text.",
        fixHint:
          "Split this text by word (each word whole in one element), or animate the whole line.",
      },
    ];
  },
];
