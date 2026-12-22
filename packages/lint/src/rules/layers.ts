import postcss from "postcss";
import { parseCss } from "@hyperframes/parsers/postcss";
import { parseLintHtml } from "../readableHtml";
import { styleRoot } from "../styleRoots";
import type { LintContext, HyperframeLintFinding } from "../context";
import type { LintRule } from "../types";
import { readAttr, readJsonAttr, truncateSnippet } from "../utils";
import { cachedExtractGsapWindows } from "./gsap";

// A 3D-transformed layer is rasterized close to whole, not clipped to the stage. Measured in a 1920x1080 preview: an
// 11000x5200 rotateX floor took layer area from 32 to 87 Mpx and the host app's own panels went blank.
const MAX_STAGE_MULTIPLE = 4;
// translate3d is left out: flat 3D translates are the usual promote-to-layer hack and keep 2D clipping.
const THREE_D_TRANSFORM =
  /\b(?:rotate[XY]|rotate3d|translateZ|scaleZ|scale3d|matrix3d|perspective)\s*\(/i;

type Box = { width?: number; height?: number; transform?: string };
type Stage = { width: number; height: number };

function pixels(value: string): number | undefined {
  const match = /^\s*(\d+(?:\.\d+)?)px\s*$/i.exec(value);
  return match ? Number(match[1]) : undefined;
}

function boxOf(container: postcss.Container): Box {
  const box: Box = {};
  container.each((node) => {
    if (node.type !== "decl") return;
    const prop = node.prop.toLowerCase();
    if (prop === "width") box.width = pixels(node.value);
    else if (prop === "height") box.height = pixels(node.value);
    else if (prop === "transform") box.transform = node.value;
  });
  return box;
}

function oversizedArea(box: Box, stage: Stage): boolean {
  if (!box.width || !box.height || !box.transform || !THREE_D_TRANSFORM.test(box.transform))
    return false;
  return box.width * box.height > stage.width * stage.height * MAX_STAGE_MULTIPLE;
}

function finding(
  box: Box,
  stage: Stage,
  where: Partial<HyperframeLintFinding>,
): HyperframeLintFinding {
  const ratio = Math.round(((box.width ?? 0) * (box.height ?? 0)) / (stage.width * stage.height));
  return {
    code: "three_d_layer_far_larger_than_stage",
    severity: "warning",
    message:
      `A ${box.width}x${box.height}px element with a 3D transform is ${ratio}x the ${stage.width}x${stage.height} stage. ` +
      `A 3D-transformed layer is drawn nearly whole, not just the part on stage, so it holds GPU memory for pixels ` +
      `nobody sees. In an editor's preview that can blank the editor's own panels.`,
    fixHint: `Size it to what the camera can see (at most ${MAX_STAGE_MULTIPLE}x the stage), or use a repeating background on a stage-sized element.`,
    ...where,
  };
}

function stageOf(rootTag: LintContext["rootTag"]): Stage | undefined {
  const width = Number.parseInt(readAttr(rootTag?.raw ?? "", "data-width") ?? "", 10);
  const height = Number.parseInt(readAttr(rootTag?.raw ?? "", "data-height") ?? "", 10);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

function parsed(read: () => postcss.Root): postcss.Root | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/** Every rule that styles an element; a keyframe step does not. */
function elementRules(styles: LintContext["styles"]): postcss.Rule[] {
  const rules: postcss.Rule[] = [];
  for (const style of styles) {
    parsed(() => styleRoot(style))?.walkRules((rule) => {
      const parent = rule.parent as postcss.AtRule | undefined;
      if (parent?.type !== "atrule" || !/keyframes$/i.test(parent.name)) rules.push(rule);
    });
  }
  return rules;
}

function styleBlockFindings(styles: LintContext["styles"], stage: Stage): HyperframeLintFinding[] {
  return elementRules(styles).flatMap((rule) => {
    const box = boxOf(rule);
    return oversizedArea(box, stage) ? [finding(box, stage, { selector: rule.selector })] : [];
  });
}

function inlineStyleFindings(tags: LintContext["tags"], stage: Stage): HyperframeLintFinding[] {
  const findings: HyperframeLintFinding[] = [];
  for (const tag of tags) {
    const inline = readJsonAttr(tag.raw, "style");
    if (!inline || !THREE_D_TRANSFORM.test(inline)) continue;
    const root = parsed(() => parseCss(inline));
    const box = root ? boxOf(root) : {};
    if (!oversizedArea(box, stage)) continue;
    const where = {
      elementId: readAttr(tag.raw, "id") || undefined,
      snippet: truncateSnippet(tag.raw),
    };
    findings.push(finding(box, stage, where));
  }
  return findings;
}

type Styles = Map<string, string>;
type Turn = { selector: string; values: Record<string, unknown> };

const OWN_DEPTH = /\b(?:translateZ|translate3d|matrix3d)\s*\(/i;
const SOLID = /#(?:[0-9a-f]{3}|[0-9a-f]{6})\b|\brgb\(|\b(?:black|white)\b/i;
const SEE_THROUGH = /transparent|\b(?:rgba|hsla)\(|\/|url\(/i;

/** Each element's declarations, later rules over earlier ones; specificity is left out. */
function stylesByElement(document: Document, styles: LintContext["styles"]): Map<Element, Styles> {
  const byElement = new Map<Element, Styles>();
  const add = (element: Element, container: postcss.Container) => {
    const own: Styles = byElement.get(element) ?? new Map();
    container.each((node) => {
      if (node.type === "decl") own.set(node.prop.toLowerCase(), node.value.trim());
    });
    byElement.set(element, own);
  };
  for (const rule of elementRules(styles))
    for (const element of matching(document, rule.selector)) add(element, rule);
  for (const element of document.querySelectorAll("[style]")) {
    const inline = parsed(() => parseCss(element.getAttribute("style") ?? ""));
    if (inline) add(element, inline);
  }
  return byElement;
}

function matching(document: Document, selector: string): Element[] {
  try {
    return [...document.querySelectorAll(selector)];
  } catch {
    return [];
  }
}

const isFaded = (style: Styles) => Number(style.get("opacity") ?? 1) < 1;

// These make the browser draw a preserve-3d group flat, so nothing in it can cut anything else.
function sharesDepth(style: Styles): boolean {
  const flattened =
    /hidden|clip|auto|scroll/.test(style.get("overflow") ?? "") ||
    isFaded(style) ||
    ["filter", "clip-path", "mask", "mask-image", "mix-blend-mode"].some((prop) => style.has(prop));
  return /preserve-3d/i.test(style.get("transform-style") ?? "") && !flattened;
}

function coversItsParent(style: Styles): boolean {
  if (/^0(?:px)?$/.test(style.get("inset") ?? "")) return true;
  return style.get("width") === "100%" && style.get("height") === "100%";
}

function isFlatWall(style: Styles): boolean {
  if (!coversItsParent(style) || style.has("transform") || isFaded(style)) return false;
  const background = [style.get("background"), style.get("background-color")].join(" ");
  return SOLID.test(background) && !SEE_THROUGH.test(background);
}

// A half turn shows the back, as on a flip card: it lies in the wall's plane and is not cut.
const leavesThePlane = (degrees: number) => Number.isFinite(degrees) && degrees % 180 !== 0;

function isTilted(style: Styles, turns: readonly Turn[]): boolean {
  const transform = style.get("transform") ?? "";
  if (OWN_DEPTH.test(transform) || turns.some(({ values }) => "z" in values)) return false;
  const angles = [...transform.matchAll(/\brotate[XY]\(\s*(-?[\d.]+)deg/gi)].map((m) =>
    Number(m[1]),
  );
  for (const { values } of turns)
    for (const name of ["rotationX", "rotationY", "rotateX", "rotateY"])
      if (name in values) angles.push(Number.parseFloat(String(values[name])));
  return angles.some(leavesThePlane);
}

const nameOf = (element: Element) =>
  element.id
    ? `#${element.id}`
    : `.${(element.getAttribute("class") ?? "").trim().split(/\s+/)[0]}`;

async function turnsIn(scripts: LintContext["scripts"]): Promise<Turn[]> {
  const windows = await Promise.all(
    scripts
      .filter(({ content }) => /rotat(?:ion|e)[XY]/.test(content))
      .map(({ content }) => cachedExtractGsapWindows(content)),
  );
  return windows.flat().map((tween) => ({
    selector: tween.targetSelector,
    values: { ...tween.fromPropertyValues, ...tween.propertyValues },
  }));
}

const tiltedElementCutByFlatSibling: LintRule<LintContext> = async ({
  source,
  styles,
  scripts,
}) => {
  if (![source, ...styles.map(({ content }) => content)].some((text) => /preserve-3d/i.test(text)))
    return [];
  const { document } = parseLintHtml(source);
  const byElement = stylesByElement(document, styles);
  const tweens = await turnsIn(scripts);
  const turnsOf = (element: Element) =>
    tweens.filter(({ selector }) => matching(document, selector).includes(element));
  return [...byElement].flatMap(([group, style]) => {
    if (!sharesDepth(style)) return [];
    const children = [...group.children].map((element) => ({
      element,
      style: byElement.get(element) ?? new Map<string, string>(),
      turns: turnsOf(element),
    }));
    const wall = children.find((child) => child.turns.length === 0 && isFlatWall(child.style));
    if (!wall) return [];
    return children
      .filter((child) => child !== wall && isTilted(child.style, child.turns))
      .map(({ element }) => cutFinding(element, wall.element));
  });
};

function cutFinding(element: Element, wall: Element): HyperframeLintFinding {
  return {
    code: "tilted_element_cut_by_flat_sibling",
    severity: "warning",
    message:
      `${nameOf(element)} is tilted in the same preserve-3d group as the flat, solid ${nameOf(wall)}. ` +
      `The part of it that turns away lies behind ${nameOf(wall)}, so it is not drawn there.`,
    fixHint: `Move ${nameOf(wall)} out of the group, or give ${nameOf(element)} a translateZ (GSAP: z) large enough to keep it in front.`,
    elementId: element.id || undefined,
    selector: nameOf(element),
  };
}

export const layerRules: LintRule<LintContext>[] = [
  tiltedElementCutByFlatSibling,
  ({ rootTag, tags, styles }) => {
    const stage = stageOf(rootTag);
    if (!stage) return [];
    return [...styleBlockFindings(styles, stage), ...inlineStyleFindings(tags, stage)];
  },
];
