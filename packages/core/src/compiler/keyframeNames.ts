import type { AtRule, Root } from "postcss";
import { parseCss } from "@hyperframes/parsers/postcss";
import { fnv1a32 } from "../canary";

const KEYFRAMES = /^(?:-\w+-)?keyframes$/i;
const ANIMATION_PROPERTY = /^(?:-\w+-)?animation(?:-name)?$/i;
const PLAIN_NAME = /^-?[a-z_][\w-]*$/i;
const PARENTHESES_STRING_OR_WORD = /\([^()]*\)|"[^"]*"|'[^']*'|[^\s,()"']+/g;
// In the `animation` shorthand these words set another property, so a rename could change one.
const SHORTHAND_KEYWORDS = new Set(
  (
    "none initial inherit unset revert revert-layer auto normal reverse alternate alternate-reverse " +
    "forwards backwards both running paused infinite linear ease ease-in ease-out ease-in-out " +
    "step-start step-end replace add accumulate"
  ).split(" "),
);

const unquote = (text: string) => text.trim().replace(/^(["'])(.*)\1$/, "$2");

function parseSheet(css: string): Root | null {
  try {
    return parseCss(css);
  } catch {
    return null;
  }
}

function keyframesContent(rule: AtRule): string {
  let content = "";
  rule.walkDecls(({ parent, prop, value, important }) => {
    const step = parent?.type === "rule" && "selector" in parent ? String(parent.selector) : "";
    content += `${step.replace(/\s+/g, "")}{${prop}:${value}${important ? "!" : ""}}`;
  });
  return content;
}

function readDefinitions(css: string): [name: string, content: string][] {
  const definitions: [string, string][] = [];
  if (!/keyframes/i.test(css)) return definitions;
  parseSheet(css)?.walkAtRules(KEYFRAMES, (rule) => {
    const name = unquote(rule.params);
    if (!PLAIN_NAME.test(name) || SHORTHAND_KEYWORDS.has(name.toLowerCase())) return;
    definitions.push([name, keyframesContent(rule)]);
  });
  return definitions;
}

function renameKeyframes(css: string, renames: ReadonlyMap<string, string>): string {
  const sheet = /keyframes|animation/i.test(css) ? parseSheet(css) : null;
  if (!sheet) return css;
  const rename = (word: string) => renames.get(unquote(word)) ?? word;
  sheet.walkAtRules(KEYFRAMES, (rule) => {
    rule.params = rename(rule.params);
  });
  sheet.walkDecls(ANIMATION_PROPERTY, (decl) => {
    decl.value = decl.value.replace(PARENTHESES_STRING_OR_WORD, rename);
  });
  return sheet.toResult({ map: false }).css;
}

/**
 * `@keyframes` names are global to the page, so where scenes define one name differently the last
 * definition plays in all of them. For each scene, returns how to rewrite its sheets so it plays its
 * own, or null to leave them. The last scene keeps the authored name, for scripts and inline styles.
 */
export function separateClashingKeyframes(
  scenes: readonly (readonly string[])[],
): Array<((css: string) => string) | null> {
  const definitionsBySheet = new Map<string, [string, string][]>();
  const contents = scenes.map((sheets) => {
    const byName = new Map<string, string>();
    for (const css of sheets) {
      let definitions = definitionsBySheet.get(css);
      if (!definitions) definitionsBySheet.set(css, (definitions = readDefinitions(css)));
      for (const [name, content] of definitions) {
        byName.set(name, (byName.get(name) ?? "") + content);
      }
    }
    return byName;
  });
  const lastContent = new Map(contents.flatMap((byName) => [...byName]));
  return contents.map((byName) => {
    const renames = new Map<string, string>();
    for (const [name, content] of byName) {
      if (lastContent.get(name) === content) continue;
      renames.set(name, `${name}--${fnv1a32(content).toString(16).padStart(8, "0")}`);
    }
    return renames.size ? (css) => renameKeyframes(css, renames) : null;
  });
}
