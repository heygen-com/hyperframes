import postcss from "postcss";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import { parseCss } from "@hyperframes/parsers/postcss";
import {
  parse,
  type Expression,
  type MemberExpression,
  type PrivateIdentifier,
  type SpreadElement,
  type Super,
} from "acorn";
import { simple } from "acorn-walk";
import type { HyperframeLintFinding, LintContext } from "../context";
import { readAttr, readDecodedAttr, truncateSnippet } from "../utils";

function positiveDimension(raw: string | null): number | null {
  if (!raw || !/^\d+(?:\.\d+)?$/.test(raw.trim())) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function nativeDimension(value: string, dimension: number): boolean {
  const pixels = value.trim().match(/^(\d+(?:\.\d+)?)px$/i);
  return pixels !== null && Number(pixels[1]) === dimension;
}

const PERCENT = /^(?:\d+(?:\.\d+)?|\.\d+)%$/;
const ZERO_EDGE = /^0(?:\.0+)?(?:px|%)?$/;
const ZERO_INSET = /^(?:0(?:\.0+)?(?:px|%)?\s*){1,4}$/;
const OTHER_LAYOUT = /^(?:all|inset(?:-.+)?|(?:min|max)-(?:width|height)|(?:inline|block)-size)$/;
const NO_ROTATION = /^(?:none|0(?:\.0+)?(?:deg|rad|grad|turn)?)$/;
const INSETS = ["inset", "inset-block", "inset-inline", "inset-block-start", "inset-block-end"];
const LAYOUT_RULES: Record<string, (value: string, width: number, height: number) => boolean> = {
  width: (value, width) => !nativeDimension(value, width) && !PERCENT.test(value),
  height: (value, _width, height) => !nativeDimension(value, height) && !PERCENT.test(value),
  ...Object.fromEntries(
    [...INSETS, "inset-inline-start", "inset-inline-end"].map((name) => [
      name,
      (value: string) => !ZERO_INSET.test(value),
    ]),
  ),
  ...Object.fromEntries(
    ["left", "top", "right", "bottom"].map((name) => [
      name,
      (value: string) => !ZERO_EDGE.test(value),
    ]),
  ),
  margin: (value) => !ZERO_INSET.test(value),
  translate: (value) => value !== "none" && !ZERO_INSET.test(value),
  rotate: (value) => !NO_ROTATION.test(value),
  animation: (value) => !/^none\b/.test(value),
  "animation-name": (value) => value !== "none",
  position: (value) => value !== "absolute",
  transform: (value) => value !== "none",
  scale: (value) => !["none", "1", "1 1"].includes(value),
  zoom: (value) => !["normal", "1", "100%"].includes(value),
};

function changesMountLayout(property: string, rawValue: string, width: number, height: number) {
  const value = rawValue
    .replace(/!\s*important\s*$/i, "")
    .trim()
    .toLowerCase();
  const name = property.toLowerCase();
  const rule = LAYOUT_RULES[name.startsWith("margin-") ? "margin" : name];
  return rule ? rule(value, width, height) : OTHER_LAYOUT.test(name);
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

function hasLayoutOverride(
  element: Element,
  width: number,
  height: number,
  styles: postcss.Root[],
): boolean {
  let changed = false;
  const inspect = (declaration: postcss.Declaration) => {
    if (changesMountLayout(declaration.prop, declaration.value, width, height)) changed = true;
  };
  try {
    parseCss(`mount { ${element.getAttribute("style") ?? ""} }`).walkDecls(inspect);
    for (const style of styles) {
      style.walkRules((rule) => {
        if (rule.parent?.type === "atrule" && /(?:^|-)keyframes$/i.test(rule.parent.name)) {
          return;
        }
        let overridesLayout = false;
        rule.walkDecls((declaration) => {
          if (changesMountLayout(declaration.prop, declaration.value, width, height)) {
            overridesLayout = true;
          }
        });
        if (!overridesLayout) return;
        const selectors = resolvedSelectors(rule).filter(
          (selector) => !/::|:(?:before|after|first-letter|first-line)\b/i.test(selector),
        );
        if (selectors.some((selector) => element.matches(selector))) changed = true;
      });
    }
  } catch {
    return true;
  }
  return changed;
}

type ScriptValue = Expression | SpreadElement | PrivateIdentifier | Super | undefined;

function stringValue(node: ScriptValue): string | undefined {
  return node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;
}

function memberName(node: MemberExpression): string | undefined {
  return !node.computed && node.property.type === "Identifier"
    ? node.property.name
    : stringValue(node.property);
}

function hasLayoutProperties(node: ScriptValue): boolean {
  if (node?.type !== "ObjectExpression") return false;
  return node.properties.some((property) => {
    if (property.type !== "Property") return false;
    const name =
      !property.computed && property.key.type === "Identifier"
        ? property.key.name
        : stringValue(property.key);
    return name === "css"
      ? hasLayoutProperties(property.value)
      : name !== undefined &&
          /^(?:scale[XY]?|transform|zoom|width|height|left|top|x|y|cssText)$/.test(name);
  });
}

function isGsapTimeline(node: ScriptValue): boolean {
  if (node?.type !== "CallExpression" || node.callee.type !== "MemberExpression") return false;
  const method = memberName(node.callee);
  return method === "timeline"
    ? node.callee.object.type === "Identifier" && node.callee.object.name === "gsap"
    : /^(?:set|to|from|fromTo)$/.test(method ?? "") && isGsapTimeline(node.callee.object);
}

type CallNode = Extract<ScriptValue, { type: "CallExpression" }>;

function isGsapReceiver(node: ScriptValue, timelines: Set<string>): boolean {
  if (node?.type === "Identifier") return node.name === "gsap" || timelines.has(node.name);
  return isGsapTimeline(node);
}

function gsapLayoutTarget(node: CallNode, timelines: Set<string>): { node: ScriptValue } | null {
  if (node.callee.type !== "MemberExpression") return null;
  const method = memberName(node.callee) ?? "";
  if (!/^(?:set|to|from|fromTo)$/.test(method) || !isGsapReceiver(node.callee.object, timelines))
    return null;
  const vars = node.arguments.slice(1, method === "fromTo" ? 3 : 2);
  return vars.some(hasLayoutProperties) ? { node: node.arguments[0] } : null;
}

function styleSetPropertyTarget(node: CallNode): { node: ScriptValue } | null {
  const callee = node.callee;
  if (callee.type !== "MemberExpression" || memberName(callee) !== "setProperty") return null;
  if (callee.object.type !== "MemberExpression" || memberName(callee.object) !== "style")
    return null;
  const property = stringValue(node.arguments[0]) ?? "";
  return /^(?:scale|transform|zoom|width|height|left|top)$/.test(property)
    ? { node: callee.object.object }
    : null;
}

function scriptLayoutTargets(ctx: LintContext): ScriptValue[] {
  const targets: ScriptValue[] = [];
  for (const { content } of ctx.scripts) {
    try {
      const ast = parse(content, {
        ecmaVersion: "latest",
        sourceType: "module",
        allowReturnOutsideFunction: true,
      });
      const timelines = new Set<string>();
      simple(ast, {
        VariableDeclarator(node) {
          if (node.id.type === "Identifier" && isGsapTimeline(node.init ?? undefined)) {
            timelines.add(node.id.name);
          }
        },
      });
      simple(ast, {
        CallExpression(node) {
          const target = gsapLayoutTarget(node, timelines) ?? styleSetPropertyTarget(node);
          if (target) targets.push(target.node);
        },
        AssignmentExpression(node) {
          const left = node.left;
          if (
            left.type === "MemberExpression" &&
            left.object.type === "MemberExpression" &&
            memberName(left.object) === "style" &&
            /^(?:scale|transform|zoom|width|height|left|top|cssText)$/.test(memberName(left) ?? "")
          ) {
            targets.push(left.object.object);
          }
        },
      });
    } catch {
      continue;
    }
  }
  return targets;
}

/** A document lookup's target: `{ id }` for getElementById, `{ selector }` for a query, else null. */
function documentLookup(node: ScriptValue): { id?: string; selector?: string } | null {
  if (node?.type !== "CallExpression" || node.callee.type !== "MemberExpression") return null;
  const owner = node.callee.object;
  if (owner.type !== "Identifier" || owner.name !== "document") return null;
  const method = memberName(node.callee);
  const argument = stringValue(node.arguments[0]);
  if (method === "getElementById") return { id: argument };
  return method === "querySelector" || method === "querySelectorAll" ? { selector: argument } : {};
}

function targetsMount(node: ScriptValue, element: Element): boolean {
  if (node?.type === "ArrayExpression")
    return node.elements.some((entry) => targetsMount(entry ?? undefined, element));
  const lookup = documentLookup(node);
  if (lookup && "id" in lookup) return Boolean(element.id) && lookup.id === element.id;
  const selector = lookup ? lookup.selector : stringValue(node);
  if (selector === undefined) return false;
  try {
    return element.matches(selector);
  } catch {
    return false;
  }
}

function soleRoot(ctx: LintContext, tagName: string): Element | undefined {
  const { document } = parseHTML(ctx.source);
  const roots = [...document.querySelectorAll("[data-composition-id]")].filter(
    (element) =>
      element.localName === tagName &&
      element.getAttribute("data-composition-id") === ctx.rootCompositionId,
  );
  return roots.length === 1 ? roots[0] : undefined;
}

const MOUNT_IDENTITY = [
  "id",
  "data-composition-id",
  "data-composition-src",
  "data-width",
  "data-height",
  "style",
];

interface Canvas {
  width: number;
  height: number;
}

/** The scale that fills `root` with a mount of the same aspect, or null when none or it already fills it. */
function fillingScale(element: Element, root: Canvas): { mount: Canvas; scale: number } | null {
  const width = positiveDimension(element.getAttribute("data-width"));
  const height = positiveDimension(element.getAttribute("data-height"));
  if (width === null || height === null) return null;
  const scale = root.width / width;
  if (scale === 1 || Math.abs(scale - root.height / height) > 0.000001) return null;
  return { mount: { width, height }, scale };
}

function mountFinding(
  ctx: LintContext,
  element: Element,
  source: string,
  root: Canvas,
  { mount, scale }: { mount: Canvas; scale: number },
): HyperframeLintFinding {
  const authoredTag = ctx.tags.find((tag) =>
    MOUNT_IDENTITY.every((name) => readDecodedAttr(tag.raw, name) === element.getAttribute(name)),
  );
  return {
    code: "subcomposition_dimensions_mismatch",
    severity: "warning",
    message: `Sub-composition "${source}" retains its ${mount.width}x${mount.height} canvas inside the ${root.width}x${root.height} root; mounts do not scale to the root automatically.`,
    elementId: element.id || undefined,
    fixHint: `If this block should fill the root canvas, set style="position: absolute; left: 0; top: 0; width: ${mount.width}px; height: ${mount.height}px; transform: scale(${Number(scale.toFixed(6))}); transform-origin: 0 0" on the mount. Keep its current size if the smaller placement is intentional.`,
    snippet: truncateSnippet(authoredTag?.raw ?? ""),
  };
}

function rootCanvas(raw: string): Canvas | null {
  const width = positiveDimension(readAttr(raw, "data-width"));
  const height = positiveDimension(readAttr(raw, "data-height"));
  return width === null || height === null ? null : { width, height };
}

function parsedStyles(ctx: LintContext): postcss.Root[] | null {
  try {
    return ctx.styles.map(({ content }) => parseCss(content));
  } catch {
    return null;
  }
}

export function subcompositionDimensionFindings(ctx: LintContext): HyperframeLintFinding[] {
  const { rootTag } = ctx;
  const canvas = rootTag ? rootCanvas(rootTag.raw) : null;
  if (!rootTag || !canvas || !ctx.tags.some((tag) => readAttr(tag.raw, "data-composition-src")))
    return [];
  const root = soleRoot(ctx, rootTag.name);
  const styles = root ? parsedStyles(ctx) : null;
  if (!root || !styles) return [];

  let scriptTargets: ScriptValue[] | undefined;
  const movedByScript = (element: Element) =>
    (scriptTargets ??= scriptLayoutTargets(ctx)).some((target) => targetsMount(target, element));
  return [...root.children].flatMap((element) => {
    const source = element.getAttribute("data-composition-src");
    const fill = source ? fillingScale(element, canvas) : null;
    if (!source || !fill) return [];
    if (hasLayoutOverride(element, fill.mount.width, fill.mount.height, styles)) return [];
    return movedByScript(element) ? [] : [mountFinding(ctx, element, source, canvas, fill)];
  });
}
