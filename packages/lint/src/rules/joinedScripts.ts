import { parseHTML } from "@hyperframes/parsers/linkedom";
import { parseCss } from "@hyperframes/parsers/postcss";
import type { LintContext, HyperframeLintFinding } from "../context";
import { elementSelectors, isKeyframesRule } from "../cssRules";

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
const RTL = `${JOINED}\\u0590-\\u05FF`;
// Indic scripts (Devanagari, Bengali, Gurmukhi, Gujarati, Oriya, Tamil,
// Telugu, Kannada, Malayalam, Sinhala) do not join letters, but they shape
// within one text run: split per code point, conjuncts (Bengali ক্ষ) fall
// apart and vowel signs (কি) detach from their consonant. They are LTR, so
// they must stay out of JOINED/RTL — only the split-by-letter check uses them.
const SHAPING = "\\u0900-\\u0DFF";
const SPLIT_SENSITIVE = `${JOINED}${SHAPING}`;
const HAS_JOINED_LETTER = new RegExp(`[${SPLIT_SENSITIVE}]`);
const HAS_RTL_LETTER = new RegExp(`[${RTL}]`);
const ATTRIBUTES_AFTER_A_SPACE_OR_SLASH = "(?:[\\s/][^>]*)?";
const LETTER_PER_ELEMENT = new RegExp(
  `>\\s*[${SPLIT_SENSITIVE}]\\s*</[a-z][\\w-]*>\\s*<[a-z][\\w-]*${ATTRIBUTES_AFTER_A_SPACE_OR_SLASH}>\\s*[${SPLIT_SENSITIVE}]\\s*<`,
  "i",
);
const SPLITS_INTO_LETTERS = [
  /\.split\(\s*(["'`])\1\s*\)/,
  /\[\s*\.\.\.\s*[\w.$]*(?:textContent|innerText)\b/,
  /Array\.from\(\s*[\w.$]*(?:textContent|innerText)\b/,
  /SplitText[\s\S]{0,200}?\bchars\b/,
];

const IGNORED_CHILD_TAGS = new Set(["SCRIPT", "STYLE", "TEMPLATE", "BR", "WBR", "LINK", "META"]);

interface LayoutProps {
  display?: string;
  flexDirection?: string;
  direction?: string;
}

interface ParsedRule extends LayoutProps {
  selectors: string[];
}

function cleanValue(raw: string): string {
  return raw
    .replace(/!\s*important\s*$/i, "")
    .trim()
    .toLowerCase();
}

function applyDecl(target: LayoutProps, prop: string, value: string): void {
  const name = prop.toLowerCase();
  if (name === "display") target.display = cleanValue(value);
  else if (name === "flex-direction") target.flexDirection = cleanValue(value);
  else if (name === "direction") target.direction = cleanValue(value);
}

function collectStyleRules(styles: LintContext["styles"] | undefined): ParsedRule[] {
  const parsed: ParsedRule[] = [];
  for (const style of styles ?? []) {
    try {
      parseCss(style.content).walkRules((rule) => {
        if (isKeyframesRule(rule)) return;
        const props: LayoutProps = {};
        rule.walkDecls((decl) => applyDecl(props, decl.prop, decl.value));
        if (!props.display && !props.flexDirection && !props.direction) return;
        const selectors = elementSelectors(rule);
        if (selectors.length > 0) parsed.push({ selectors, ...props });
      });
    } catch {
      // Ignore malformed stylesheets; CSS syntax rules report them separately.
    }
  }
  return parsed;
}

function safeMatches(el: Element, selector: string): boolean {
  try {
    return el.matches(selector);
  } catch {
    return false;
  }
}

function resolveProps(el: Element, rules: readonly ParsedRule[]): LayoutProps {
  const props: LayoutProps = {};
  for (const rule of rules) {
    if (!rule.selectors.some((selector) => safeMatches(el, selector))) continue;
    if (rule.display) props.display = rule.display;
    if (rule.flexDirection) props.flexDirection = rule.flexDirection;
    if (rule.direction) props.direction = rule.direction;
  }
  const inline = el.getAttribute("style");
  if (inline) {
    try {
      parseCss(`el { ${inline} }`).walkDecls((decl) => applyDecl(props, decl.prop, decl.value));
    } catch {
      // Ignore malformed inline style declarations.
    }
  }
  return props;
}

function hasExplicitRtlDirection(
  el: Element,
  rules: readonly ParsedRule[],
  cache: WeakMap<Element, LayoutProps>,
): boolean {
  let cur: Element | null = el;
  while (cur) {
    const dir = cur.getAttribute("dir")?.trim().toLowerCase();
    if (dir === "rtl" || dir === "auto") return true;
    if (dir === "ltr") return false;
    let props = cache.get(cur);
    if (!props) {
      props = resolveProps(cur, rules);
      cache.set(cur, props);
    }
    if (props.direction === "rtl") return true;
    if (props.direction === "ltr") return false;
    cur = cur.parentElement;
  }
  return false;
}

function isHorizontalFlex(props: LayoutProps): boolean {
  if (props.display !== "flex" && props.display !== "inline-flex") return false;
  return (
    props.flexDirection !== "column" &&
    props.flexDirection !== "column-reverse" &&
    props.flexDirection !== "row-reverse"
  );
}

function isUndirectedRtlWordRow(
  el: Element,
  rules: readonly ParsedRule[],
  cache: WeakMap<Element, LayoutProps>,
): boolean {
  const rtlChildren = Array.from(el.children).filter(
    (child) =>
      !IGNORED_CHILD_TAGS.has(child.tagName.toUpperCase()) &&
      HAS_RTL_LETTER.test(child.textContent ?? ""),
  );
  if (rtlChildren.length < 2) return false;
  if (hasExplicitRtlDirection(el, rules, cache)) return false;
  const props = cache.get(el) ?? resolveProps(el, rules);
  cache.set(el, props);
  if (isHorizontalFlex(props)) return true;
  let inlineBlockCount = 0;
  for (const child of rtlChildren) {
    const childProps = cache.get(child) ?? resolveProps(child, rules);
    cache.set(child, childProps);
    if (childProps.display === "inline-block") inlineBlockCount++;
    if (inlineBlockCount >= 2) return true;
  }
  return false;
}

function checkRtlWordRowMissingDir(ctx: LintContext): HyperframeLintFinding[] {
  if (!HAS_RTL_LETTER.test(ctx.source)) return [];
  const rules = collectStyleRules(ctx.styles);
  const { document } = parseHTML(ctx.source);
  const root = document.body ?? document.documentElement;
  if (!root) return [];
  const cache = new WeakMap<Element, LayoutProps>();
  const elements = [root, ...Array.from(root.querySelectorAll("*"))];
  for (const el of elements) {
    if (IGNORED_CHILD_TAGS.has(el.tagName.toUpperCase())) continue;
    if (isUndirectedRtlWordRow(el, rules, cache)) {
      return [
        {
          code: "rtl_word_row_missing_dir",
          severity: "warning",
          message:
            'RTL word row lays out inline-block or flex words without dir="rtl" or direction: rtl, ' +
            "so the words render in left-to-right (reversed) order.",
          fixHint:
            'Add dir="rtl" (or CSS direction: rtl) on the word-row container so words read right to left.',
        },
      ];
    }
  }
  return [];
}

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
          "Text in a joining or shaping script (Arabic, Bengali, Devanagari, …) split into one " +
          "element per letter renders broken: a browser joins and shapes letters only within " +
          "one run of text, so conjuncts and vowel signs fall apart.",
        fixHint:
          "Split this text by word (each word whole in one element), or animate the whole line.",
      },
    ];
  },
  checkRtlWordRowMissingDir,
];
