import type postcss from "postcss";

const PSEUDO_ELEMENT_SELECTOR = /::|:(?:before|after|first-letter|first-line)\b/i;

export function isKeyframesRule(rule: postcss.Rule): boolean {
  return rule.parent?.type === "atrule" && /(?:^|-)keyframes$/i.test(rule.parent.name);
}

/** A nested rule's selectors as written out in full: `&` is its parent, and no `&` means a descendant. */
function resolvedSelectors(rule: postcss.Rule): string[] {
  if (rule.parent?.type !== "rule") return rule.selectors;
  return resolvedSelectors(rule.parent as postcss.Rule).flatMap((parent) =>
    rule.selectors.map((own) =>
      own.includes("&") ? own.replaceAll("&", parent) : `${parent} ${own}`,
    ),
  );
}

/** Selectors on `rule` that target elements directly, excluding pseudo-elements. */
export function elementSelectors(rule: postcss.Rule): string[] {
  return resolvedSelectors(rule).filter((selector) => !PSEUDO_ELEMENT_SELECTOR.test(selector));
}
