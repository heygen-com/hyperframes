/**
 * Phase 3 mapper: figma node tree → editable HTML with inline styles
 * (design spec §7, hybrid fidelity routing).
 *
 * - Geometry is exact for free: absolute positioning at figma bounds inside
 *   a fixed-size root — no responsive reflow, no drift.
 * - CSS where CSS is faithful: solid/linear-gradient fills, corner radius,
 *   solid strokes, opacity, drop shadow, blur, text styles.
 * - Everything CSS can't match faithfully (vectors, boolean ops, exotic
 *   paint, IMAGE fills) routes to the rasterize list — the caller exports
 *   those nodes as images (Phase 1) and fills in the placeholder src. A
 *   rasterized node's own fill/corner-radius CSS is never emitted — the
 *   exported image already contains it; adding both double-paints (a flat
 *   color block behind/around the real art).
 * - Bindings (§7.1): resolved sites emit var(--slug, literal) so a brand
 *   refresh propagates; unresolved sites bake the literal and carry a
 *   data-figma-unresolved flag. Never a dangling var().
 * - visible:false nodes and fills are skipped — figma's own renderer
 *   semantics, not ours.
 */

import type { FigmaNodeDocument } from "./client";
import { figmaColorToCss } from "./color";
import { childDocuments } from "./nodeDocument";
import type { ResolveBindingsResult } from "./resolveBindings";

export interface RasterizeRequest {
  nodeId: string;
  name: string;
  slug: string;
}

export interface NodeToHtmlResult {
  html: string;
  rasterize: RasterizeRequest[];
}

const RASTERIZE_TYPES = new Set([
  "VECTOR",
  "BOOLEAN_OPERATION",
  "STAR",
  "LINE",
  "POLYGON",
  "REGULAR_POLYGON",
]);

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function boxOf(node: FigmaNodeDocument): Box | null {
  const b = node.absoluteBoundingBox;
  if (
    isRecord(b) &&
    typeof b.x === "number" &&
    typeof b.y === "number" &&
    typeof b.width === "number" &&
    typeof b.height === "number"
  )
    return { x: b.x, y: b.y, width: b.width, height: b.height };
  return null;
}

export { slugify } from "../tokenSlug";
import { cssVariableName as cssVarName, slugify } from "../tokenSlug";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

function visibleEntries(list: unknown): Record<string, unknown>[] {
  if (!Array.isArray(list)) return [];
  return list.filter(
    (entry): entry is Record<string, unknown> => isRecord(entry) && entry.visible !== false,
  );
}

function visibleFills(node: FigmaNodeDocument): Record<string, unknown>[] {
  return visibleEntries(node.fills);
}

function paintOpacity(fill: Record<string, unknown>): number {
  return typeof fill.opacity === "number" ? fill.opacity : 1;
}

function gradientCss(fill: Record<string, unknown>): string | null {
  const stops = fill.gradientStops;
  if (!Array.isArray(stops)) return null;
  const parts: string[] = [];
  for (const stop of stops) {
    if (!isRecord(stop) || typeof stop.position !== "number") return null;
    const color = figmaColorToCss(stop.color, paintOpacity(fill));
    if (color === null) return null;
    parts.push(`${color} ${round(stop.position * 100)}%`);
  }
  if (parts.length === 0) return null;
  // ponytail: fixed 180deg; exact angle from gradientHandlePositions when the
  // probe confirms the handle-space math (spec §7.1 probe list).
  return `linear-gradient(180deg, ${parts.join(", ")})`;
}

function fillCss(node: FigmaNodeDocument): string | null {
  const [fill] = visibleFills(node);
  if (!fill) return null;
  if (fill.type === "SOLID") return figmaColorToCss(fill.color, paintOpacity(fill));
  if (fill.type === "GRADIENT_LINEAR") return gradientCss(fill);
  return null;
}

// Export image-led stacks intact on any node. Behind a CSS fill, only a
// nontransparent photo needs the layer to be exported as an image.
function hasImageFill(node: FigmaNodeDocument): boolean {
  return visibleFills(node).some(
    (fill, index) => fill.type === "IMAGE" && (index === 0 || paintOpacity(fill) > 0),
  );
}

// Figma ignores the spread on any other layer (`spread` in its REST API's BaseShadowEffect).
function drawsShadowSpread(node: FigmaNodeDocument): boolean {
  if (node.type === "RECTANGLE" || node.type === "ELLIPSE") return true;
  return (
    ["FRAME", "COMPONENT", "INSTANCE"].includes(node.type) &&
    node.clipsContent === true &&
    visibleFills(node).some((fill) => paintOpacity(fill) > 0)
  );
}

function dropShadowCss(effect: Record<string, unknown>, withSpread: boolean): string | null {
  if (!isRecord(effect.offset)) return null;
  const color = figmaColorToCss(effect.color);
  const { x, y } = effect.offset;
  if (color === null || typeof x !== "number" || typeof y !== "number") return null;
  const radius = typeof effect.radius === "number" ? effect.radius : 0;
  const spread = withSpread && typeof effect.spread === "number" ? round(effect.spread) : 0;
  const lengths = `${round(x)}px ${round(y)}px ${round(radius)}px`;
  return spread === 0 ? `${lengths} ${color}` : `${lengths} ${spread}px ${color}`;
}

const SIDES = ["top", "right", "bottom", "left"] as const;

/** Per-side weights when the design sets them apart, else null. */
function sideWeights(node: FigmaNodeDocument): number[] | null {
  const weights = node.individualStrokeWeights;
  if (!isRecord(weights)) return null;
  return SIDES.map((side) => {
    const weight = weights[side];
    return typeof weight === "number" ? weight : 0;
  });
}

/** How much of the stroke lies inside the box. */
function strokeInsideShare(node: FigmaNodeDocument): number {
  if (node.strokeAlign === "OUTSIDE") return 0;
  return node.strokeAlign === "CENTER" ? 0.5 : 1;
}

/** One shadow per stroked side; the part inside the box is inset. */
function sideStrokeShadows(weights: number[], insideShare: number, color: string): string[] {
  const directions = [
    [0, 1],
    [-1, 0],
    [0, -1],
    [1, 0],
  ];
  return weights.flatMap((weight, side) => {
    const [dx = 0, dy = 0] = directions[side] ?? [];
    const inside = weight * insideShare;
    const outside = weight - inside;
    const shadow = (size: number) => `${round(dx * size)}px ${round(dy * size)}px 0px ${color}`;
    return [
      ...(inside > 0 ? [`inset ${shadow(inside)}`] : []),
      ...(outside > 0 ? [shadow(-outside)] : []),
    ];
  });
}

/** Figma paints the stroke of a frame that clips its content over its children, any other stroke under them. */
function strokesOverChildren(node: FigmaNodeDocument): boolean {
  return (
    node.clipsContent === true && childDocuments(node).some((child) => child.visible !== false)
  );
}

type StrokePart = "whole" | "inside" | "outside";

interface StrokeCss {
  outline: string[];
  shadows: string[];
}

function drawOutline(
  node: FigmaNodeDocument,
  color: string,
  width: number,
  offset: number,
): string[] {
  if (width <= 0) return [];
  const dashed = Array.isArray(node.strokeDashes) && node.strokeDashes.length > 0;
  const css = `outline: ${round(width)}px ${dashed ? "dashed" : "solid"} ${color}`;
  return offset === 0 ? [css] : [css, `outline-offset: ${round(offset)}px`];
}

/** The "inside" part is the whole outline too: the frame's own clip cuts that element to its box. */
function outlineCss(node: FigmaNodeDocument, color: string, part: StrokePart): string[] {
  const weight = typeof node.strokeWeight === "number" ? node.strokeWeight : 0;
  const inside = weight * strokeInsideShare(node);
  // Two touching halves leave a hairline on round corners, and two overlapping ones darken a translucent stroke.
  if (part === "outside" && bakesBoundPaint(node, "strokes"))
    return drawOutline(node, color, weight - inside, 0);
  const share = { whole: weight, inside, outside: weight - inside }[part];
  return share === 0 ? [] : drawOutline(node, color, weight, -inside);
}

/**
 * A stroke never moves layout in figma, but a CSS border would: children are
 * positioned from the inner edge of their parent's border. An outline follows
 * the corner radius and moves nothing. It has no per-side widths, so those
 * become shadows, returned for the node's one box-shadow declaration.
 */
function strokeCss(node: FigmaNodeDocument, ctx: RenderContext, part: StrokePart): StrokeCss {
  const color = node.type === "TEXT" ? null : strokeValue(node, ctx);
  if (color === null) return { outline: [], shadows: [] };
  const sides = sideWeights(node);
  if (sides === null) return { outline: outlineCss(node, color, part), shadows: [] };
  const shadows = sideStrokeShadows(sides, strokeInsideShare(node), color).filter(
    (shadow) => part === "whole" || shadow.startsWith("inset") === (part === "inside"),
  );
  return { outline: [], shadows };
}

/** Without this layer, a child that reaches the frame's edge, such as a full-width photo in a card, hides the border. */
function strokeOverlayHtml(node: FigmaNodeDocument, ctx: RenderContext): string[] {
  if (!strokesOverChildren(node)) return [];
  const { outline, shadows } = strokeCss(node, ctx, "inside");
  if (outline.length + shadows.length === 0) return [];
  const styles = [
    "position: absolute",
    "inset: 0",
    "border-radius: inherit",
    "pointer-events: none",
    ...outline,
    ...(shadows.length > 0 ? [`box-shadow: ${shadows.join(", ")}`] : []),
  ];
  return [`<div data-figma-stroke="" style="${escapeHtml(styles.join("; "))}"></div>`];
}

function effectsCss(node: FigmaNodeDocument, styles: string[], strokeShadows: string[]): void {
  const shadows = [...strokeShadows];
  for (const effect of visibleEntries(node.effects)) {
    if (effect.type === "DROP_SHADOW") {
      const shadow = dropShadowCss(effect, drawsShadowSpread(node));
      if (shadow !== null) shadows.push(shadow);
    } else if (effect.type === "LAYER_BLUR" && typeof effect.radius === "number") {
      styles.push(`filter: blur(${round(effect.radius)}px)`);
    }
  }
  // One declaration for all of them: a second box-shadow would replace the first.
  if (shadows.length > 0)
    styles.push(`${node.type === "TEXT" ? "text" : "box"}-shadow: ${shadows.join(", ")}`);
}

/** Chrome draws U+2028, figma's Shift+Enter break, as nothing. */
function textOf(node: FigmaNodeDocument): string {
  return typeof node.characters === "string" ? node.characters.replaceAll("\u2028", "\n") : "";
}

const TEXT_ALIGN = new Map<unknown, string>([
  ["LEFT", "left"],
  ["CENTER", "center"],
  ["RIGHT", "right"],
  ["JUSTIFIED", "justify"],
]);

const TEXT_BLOCK_ALIGN = new Map<unknown, string>([
  ["CENTER", "center"],
  ["BOTTOM", "end"],
]);

function textAlignmentCss(style: Record<string, unknown>, styles: string[]): void {
  const inline = TEXT_ALIGN.get(style.textAlignHorizontal);
  if (inline !== undefined) styles.push(`text-align: ${inline}`);
  const block = TEXT_BLOCK_ALIGN.get(style.textAlignVertical);
  if (block !== undefined) styles.push(`align-content: ${block}`);
}

function textCss(node: FigmaNodeDocument, styles: string[]): void {
  styles.push("white-space: pre-wrap");
  const s = node.style;
  if (!isRecord(s)) return;
  // fontFamily is the one content-controlled string that reaches CSS — strip
  // quote/escape chars so it can't break out of the font-family value (the
  // whole style attribute is additionally HTML-escaped at emission).
  if (typeof s.fontFamily === "string")
    styles.push(`font-family: '${s.fontFamily.replace(/['"\\;]/g, "")}'`);
  if (typeof s.fontWeight === "number") styles.push(`font-weight: ${s.fontWeight}`);
  if (typeof s.fontSize === "number") styles.push(`font-size: ${round(s.fontSize)}px`);
  if (typeof s.lineHeightPx === "number") styles.push(`line-height: ${round(s.lineHeightPx)}px`);
  if (typeof s.letterSpacing === "number" && s.letterSpacing !== 0)
    styles.push(`letter-spacing: ${round(s.letterSpacing)}px`);
  textAlignmentCss(s, styles);
  if (isVerticallyTrimmed(node, s.lineHeightPx)) {
    styles.push("text-box-trim: trim-both", "text-box-edge: cap alphabetic");
  }
}

/**
 * Vertical trim: a figma text box SHORTER than its line-height is
 * cap-height-trimmed bounds. Browsers place glyphs with half-leading and
 * overflow the short box downward (~6px low on a 70px font, measured
 * against figma's own render). text-box-trim reproduces figma's trim in
 * the render engine (Chrome). Single-line text only.
 */
function isVerticallyTrimmed(node: FigmaNodeDocument, lineHeightPx: unknown): boolean {
  if (typeof lineHeightPx !== "number") return false;
  const box = boxOf(node);
  if (box === null || box.height >= lineHeightPx - 1) return false;
  return typeof node.characters === "string" && !textOf(node).includes("\n");
}

interface RenderContext {
  origin: Box;
  bindings: ResolveBindingsResult;
  rasterize: RasterizeRequest[];
  usedSlugs: Set<string>;
}

function uniqueSlug(ctx: RenderContext, name: string): string {
  const raw = slugify(name);
  // A digit-leading id ("3D Object" → "3d-object") is valid HTML but not a
  // valid CSS selector — querySelector("#3d-object") throws, which breaks
  // GSAP targeting and figma-motion translation. Prefix so ids stay
  // selector-safe.
  const base = /^[0-9]/.test(raw) ? `n${raw}` : raw;
  let slug = base;
  let n = 2;
  while (ctx.usedSlugs.has(slug)) slug = `${base}-${n++}`;
  ctx.usedSlugs.add(slug);
  return slug;
}

type PaintProperty = "fills" | "strokes";

function drawnPaint(
  node: FigmaNodeDocument,
  property: PaintProperty,
): Record<string, unknown> | undefined {
  return visibleEntries(node[property])[0];
}

/** The paint's variable holds only the colour, so a var() would drop the opacity of a translucent paint. */
function bakesBoundPaint(node: FigmaNodeDocument, property: PaintProperty): boolean {
  const paint = drawnPaint(node, property);
  return !!paint && paintOpacity(paint) < 1;
}

function boundOr(
  node: FigmaNodeDocument,
  property: PaintProperty,
  literal: string,
  ctx: RenderContext,
): string {
  const resolved = ctx.bindings.resolved.find(
    (r) => r.nodeId === node.id && r.property === property,
  );
  if (resolved && !bakesBoundPaint(node, property))
    return `var(${cssVarName(resolved.compositionVariableId)}, ${literal})`;
  return literal;
}

function backgroundValue(node: FigmaNodeDocument, ctx: RenderContext): string | null {
  const literal = fillCss(node);
  return literal === null ? null : boundOr(node, "fills", literal, ctx);
}

function strokeValue(node: FigmaNodeDocument, ctx: RenderContext): string | null {
  const stroke = drawnPaint(node, "strokes");
  if (stroke?.type !== "SOLID") return null;
  const literal = figmaColorToCss(stroke.color, paintOpacity(stroke));
  return literal === null ? null : boundOr(node, "strokes", literal, ctx);
}

function unresolvedAttr(node: FigmaNodeDocument, ctx: RenderContext): string {
  const props = ctx.bindings.unresolved.filter((u) => u.nodeId === node.id).map((u) => u.property);
  for (const property of ["fills", "strokes"] as const) {
    const bound = ctx.bindings.resolved.some(
      (r) => r.nodeId === node.id && r.property === property,
    );
    if (bound && bakesBoundPaint(node, property)) props.push(property);
  }
  if (props.length === 0) return "";
  return ` data-figma-unresolved="${escapeHtml(props.join(" "))}"`;
}

function geometryCss(node: FigmaNodeDocument, parentBox: Box, isRoot: boolean): string[] {
  const box = boxOf(node);
  const styles: string[] = [];
  if (!box) return styles;
  if (isRoot) {
    styles.push(
      "position: relative",
      `width: ${round(box.width)}px`,
      `height: ${round(box.height)}px`,
    );
  } else {
    // CSS absolute positioning is relative to the nearest positioned
    // ancestor — the PARENT's box, not the root origin. Subtracting the root
    // for every depth double-offsets nested children (each level re-adds its
    // ancestors' offsets), drifting content down-right and off-frame.
    styles.push(
      "position: absolute",
      `left: ${round(box.x - parentBox.x)}px`,
      `top: ${round(box.y - parentBox.y)}px`,
      `width: ${round(box.width)}px`,
      `height: ${round(box.height)}px`,
    );
  }
  return styles;
}

/** Figma leaves cornerRadius out when the corners differ; the list runs clockwise from the top left, as in CSS. */
function mixedCornerRadii(node: FigmaNodeDocument): string | null {
  const radii = node.rectangleCornerRadii;
  if (!Array.isArray(radii) || radii.length !== 4) return null;
  if (!radii.every((r) => typeof r === "number" && r >= 0) || !radii.some((r) => r > 0))
    return null;
  return radii.map((r) => `${round(r)}px`).join(" ");
}

/** Corner-radius + clip describe the node's OWN shape — meaningless once
 * that shape has already been baked into a rasterized image (see
 * decorationCss). Opacity stays separate: it's compositing, still correct
 * to apply on top of a raster/vector export. */
function cornerAndClipCss(node: FigmaNodeDocument, styles: string[]): void {
  const mixedRadii = mixedCornerRadii(node);
  if (node.type === "ELLIPSE") {
    styles.push("border-radius: 50%");
  } else if (typeof node.cornerRadius === "number" && node.cornerRadius > 0) {
    styles.push(`border-radius: ${round(node.cornerRadius)}px`);
  } else if (mixedRadii !== null) {
    styles.push(`border-radius: ${mixedRadii}`);
  }
  if (node.clipsContent === true) styles.push("overflow: hidden");
}

function opacityCss(node: FigmaNodeDocument, styles: string[]): void {
  if (typeof node.opacity === "number" && node.opacity < 1)
    styles.push(`opacity: ${round(node.opacity)}`);
}

function decorationCss(node: FigmaNodeDocument, ctx: RenderContext, rasterized: boolean): string[] {
  const styles: string[] = [];
  let strokeShadows: string[] = [];
  // A rasterized node's fill/shape is already baked into the exported image
  // — background-color/border-radius on top of it would double-paint (a
  // flat color block behind or around the real art). Opacity and effects
  // (shadow/blur) aren't baked by the export, so those still apply.
  if (!rasterized) {
    // backgroundValue is the binding-aware path (var(--slug, literal)) — TEXT
    // color goes through it too, so a token-bound text fill keeps its link.
    const bg = backgroundValue(node, ctx);
    if (node.type === "TEXT") {
      if (bg !== null) styles.push(`color: ${bg}`);
      textCss(node, styles);
    } else if (bg !== null) {
      // background-color (longhand) for solid fills, never the shorthand: GSAP
      // backgroundColor tweens can't read a var() through the shorthand (its
      // pending-substitution longhands serialize empty), so .from/.to on an
      // imported node would settle on transparent instead of the token color.
      styles.push(bg.includes("gradient(") ? `background: ${bg}` : `background-color: ${bg}`);
    }
    cornerAndClipCss(node, styles);
    const stroke = strokeCss(node, ctx, strokesOverChildren(node) ? "outside" : "whole");
    styles.push(...stroke.outline);
    strokeShadows = stroke.shadows;
  }
  opacityCss(node, styles);
  effectsCss(node, styles, strokeShadows);
  return styles;
}

// ponytail: depth cap so a runaway auto-generated tree degrades to a skip
// instead of a RangeError; real figma frames are nowhere near this deep.
const MAX_DEPTH = 500;

function renderChildren(
  node: FigmaNodeDocument,
  ctx: RenderContext,
  depth: number,
  parentBox: Box,
): string {
  const childHtml: string[] = [];
  for (const child of childDocuments(node)) {
    const rendered = renderNodeHtml(child, ctx, false, depth + 1, parentBox);
    if (rendered.length > 0) childHtml.push(rendered);
  }
  childHtml.push(...strokeOverlayHtml(node, ctx));
  return childHtml.length > 0 ? `\n${childHtml.join("\n")}\n` : "";
}

function renderNodeHtml(
  node: FigmaNodeDocument,
  ctx: RenderContext,
  isRoot: boolean,
  depth = 0,
  parentBox: Box = ctx.origin,
): string {
  if (node.visible === false || depth > MAX_DEPTH) return "";
  const slug = uniqueSlug(ctx, node.name);
  const rasterized = RASTERIZE_TYPES.has(node.type) || hasImageFill(node);
  const style = escapeHtml(
    [...geometryCss(node, parentBox, isRoot), ...decorationCss(node, ctx, rasterized)].join("; "),
  );
  // data-hf-snippet marks the file as a mountable fragment, not a standalone
  // composition — the project linter skips composition-root rules for it.
  const snippetAttr = isRoot ? ' data-hf-snippet=""' : "";
  const idAttrs = `id="${slug}"${snippetAttr} data-figma-id="${escapeHtml(node.id)}"${unresolvedAttr(node, ctx)}`;

  if (rasterized) {
    ctx.rasterize.push({ nodeId: node.id, name: node.name, slug });
    return `<img ${idAttrs} data-figma-rasterize="${escapeHtml(node.id)}" alt="${escapeHtml(node.name)}" style="${style}" />`;
  }

  if (node.type === "TEXT") {
    return `<div ${idAttrs} style="${style}">${escapeHtml(textOf(node))}</div>`;
  }

  return `<div ${idAttrs} style="${style}">${renderChildren(node, ctx, depth, boxOf(node) ?? parentBox)}</div>`;
}

export interface NodeToHtmlOptions {
  /** override for the ROOT element's slug/id — variant frames are often all
   * named "Platform=Desktop", so the caller's --name must reach the DOM id,
   * not just the output directory */
  rootName?: string;
}

export function nodeToHtml(
  root: FigmaNodeDocument,
  bindings: ResolveBindingsResult,
  opts: NodeToHtmlOptions = {},
): NodeToHtmlResult {
  const origin = boxOf(root) ?? { x: 0, y: 0, width: 0, height: 0 };
  const ctx: RenderContext = { origin, bindings, rasterize: [], usedSlugs: new Set() };
  const rootForRender = opts.rootName !== undefined ? { ...root, name: opts.rootName } : root;
  const html = renderNodeHtml(rootForRender, ctx, true);
  return { html, rasterize: ctx.rasterize };
}
