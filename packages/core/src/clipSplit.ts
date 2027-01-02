import { parse as parseJs, tokenizer as tokenizeJs, tokTypes } from "acorn";
import postcss from "postcss";
import { assignHfIds, walkCompositionDescendants } from "@hyperframes/parsers/hf-ids";
import { readMediaOffsetSeconds, readPlaybackRate } from "@hyperframes/parsers/media-duration";
import { parseCss } from "@hyperframes/parsers/postcss";
import {
  compositionScopeOf,
  findReferenceTargetEl,
  resolveReferencedDuration,
  resolveReferencedStart,
  type RefResolverEl,
} from "@hyperframes/parsers/reference-resolver";
import { mountsComposition } from "@hyperframes/parsers/sub-composition-validity";
import {
  splitAnimationsInScript,
  syncPositionHoldsBeforeKeyframes,
} from "@hyperframes/parsers/gsap-writer-acorn";
import { findTimelineScript } from "@hyperframes/parsers/gsap-parser-acorn";
import {
  HF_AUDIO_AUTOMATION_ATTR,
  HF_AUDIO_AUTOMATION_VERSION,
  MAX_AUTOMATION_POINTS,
  parseAutomation,
  sampleAutomationLane,
  serializeAutomation,
  shiftAutomationAttr,
  VOLUME_TARGET,
  type HfAutomationLane,
  type HfAutomationPoint,
} from "./audioAutomation";
import {
  clampFadesToDuration,
  fadeGain,
  HF_AUDIO_FADE_IN_ATTR,
  HF_AUDIO_FADE_OUT_ATTR,
  readElementFades,
  readFadeSeconds,
  type AudioFades,
} from "./audioFade";
import { HF_AUDIO_FX_ATTR } from "./audioFx";
import { clampAudioGain, MAX_AUDIO_GAIN } from "./audioGain";
import {
  escapeCssAttributeValue,
  escapeCssIdentifier,
  parseAttributeSelector,
  replaceSelectorAttributeTokens,
  replaceSelectorIdTokens,
  selectorIdTokens,
} from "./compiler/selectorIdTokens";
import {
  parseNumeric,
  parseStartExpression,
  readClipTiming,
  serializeStartReference,
  SPLIT_BOUNDARY_EPSILON_S,
  writeClipTiming,
  type ReferenceExpression,
} from "./compositionContract";
import { isGsapCoreUrl } from "./gsapCdn";
import { resolveRateSpec, sourceTimeAt } from "./speedRamp";

/** Why a split changed nothing. */
export type SplitRefusal = "reference-without-range" | "no-duration" | "outside-clip";

/** The clip's row as the caller sees it, for a clip whose source has no window of its own. */
export interface SplitRange {
  start: number;
  duration: number;
  playbackStart?: number;
  playbackRate?: number;
  /** Stamped on both halves so inserting the copy can't move either to another row. */
  track?: number;
}

/** Everything a split needs, read before anything is written. */
export interface SplitPlan {
  el: Element;
  /** `el`, or the timed media an untimed wrapper is a view of. */
  timed: Element;
  timedMediaSelector: string | null;
  start: number;
  duration: number;
  splitTime: number;
  startsAfter: Extract<ReferenceExpression, { kind: "reference" }> | null;
  range?: SplitRange;
}

export interface SplitDone {
  rightHalf: Element;
  newId: string;
  originalId: string | null;
  /** Each style block and script the split rewrote, with its text before. */
  rewritten: Array<{ element: Element; before: string }>;
  skippedSelectors: string[];
}

const TIMED_MEDIA = "video[data-start], audio[data-start]";
const roundMs = (seconds: number) => Math.round(seconds * 1000) / 1000;

function windowOf(el: Element): { start: number; duration: number } {
  const timing = readClipTiming(el);
  return { start: timing.start ?? 0, duration: timing.duration ?? 0 };
}

function isWindowOf(media: { start: number; duration: number }, row?: SplitRange): boolean {
  if (media.duration <= 0) return false;
  const near = (a: number, b: number) => Math.abs(a - b) < 0.001;
  return !row || (near(media.start, row.start) && near(media.duration, row.duration));
}

/** Where `el` would be cut at `splitTime`, or why it can't be. Reads only. */
export function planSplit(
  el: Element,
  splitTime: number,
  range?: SplitRange,
): SplitPlan | { refusal: SplitRefusal } {
  // An untimed wrapper whose row is its timed media's own window is a view of that media: cut the media.
  const innerMedia =
    el.hasAttribute("data-start") ||
    windowOf(el).duration > 0 ||
    el.matches("[data-composition-src], [data-composition-id]")
      ? null
      : el.querySelector(TIMED_MEDIA);
  const timedMedia = innerMedia && isWindowOf(windowOf(innerMedia), range) ? innerMedia : null;
  const timed = timedMedia ?? el;

  let { start, duration } = windowOf(timed);
  const reference = readClipTiming(timed).startExpression;
  const startsAfter = reference?.kind === "reference" ? reference : null;
  if (startsAfter) {
    if (!range) return { refusal: "reference-without-range" };
    start = range.start;
  }
  // A GSAP-animated clip carries its window in the script; the caller's range is the one it shows.
  if (duration <= 0 && range && range.duration > 0) {
    start = range.start;
    duration = range.duration;
  }
  if (duration <= 0) return { refusal: "no-duration" };
  if (
    splitTime < start + SPLIT_BOUNDARY_EPSILON_S ||
    splitTime > start + duration - SPLIT_BOUNDARY_EPSILON_S
  )
    return { refusal: "outside-clip" };
  return {
    el,
    timed,
    timedMediaSelector: timedMedia ? TIMED_MEDIA : null,
    start,
    duration,
    splitTime,
    startsAfter,
    range,
  };
}

export function nextUniqueId(
  document: Document,
  base: string,
  taken?: ReadonlySet<string>,
): string {
  let id = base;
  for (let suffix = 2; document.getElementById(id) || taken?.has(id); suffix++)
    id = `${base}-${suffix}`;
  return id;
}

function allCompositionIds(document: Document): Set<string | null> {
  const ids = new Set<string | null>();
  walkCompositionDescendants(document, (node) => {
    if (node.hasAttribute("data-composition-id")) ids.add(node.getAttribute("data-composition-id"));
  });
  return ids;
}

/** The scripts directly in the composition `owner` (null: outside every composition). */
function scriptsOf(document: Document, owner: Element | null): Element[] {
  const scripts: Element[] = [];
  walkCompositionDescendants(document, (node) => {
    if (node.tagName.toLowerCase() !== "script") return;
    if ((node.parentElement?.closest("[data-composition-id]") ?? null) === owner)
      scripts.push(node);
  });
  return scripts;
}

/** The timeline script that drives `el`: its composition's, else the nearest composition around it with one. */
export function compositionScriptOf(document: Document, el: Element): Element | null {
  for (let owner = el.parentElement?.closest("[data-composition-id]") ?? null; ; ) {
    const script = findTimelineScript(scriptsOf(document, owner));
    if (script || owner === null) return script;
    owner = owner.parentElement?.closest("[data-composition-id]") ?? null;
  }
}

type AstNode = { type: string; start: number; end: number; [key: string]: unknown };

function walkAst(node: unknown, visit: (node: AstNode) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) return node.forEach((child) => walkAst(child, visit));
  const ast = node as AstNode;
  if (typeof ast.type === "string") visit(ast);
  for (const [key, child] of Object.entries(ast)) if (key !== "type") walkAst(child, visit);
}

const isTimelinesRef = (node: unknown): boolean => {
  const n = node as AstNode | undefined;
  if (!n) return false;
  if (n.type === "Identifier") return n.name === "__timelines";
  return n.type === "MemberExpression" && isTimelinesRef(n.property) && !n.computed;
};

type Edit = { start: number; end: number; text: string };
type Rename = { from: string; to: string };
type KeyNode = AstNode & { value?: unknown; name?: string };

/** Renames every `#id` in a selector that `ids` maps. */
const idRenamer = (ids: ReadonlyMap<string, string>) => {
  const oldIds = [...ids.keys()];
  return (selector: string) =>
    replaceSelectorIdTokens(selector, oldIds, (id) => `#${escapeCssIdentifier(ids.get(id)!)}`);
};

function findMemberDotOffset(script: string, from: number, to: number): number {
  let dot = -1;
  for (const token of tokenizeJs(script.slice(from, to), { ecmaVersion: "latest" })) {
    if (token.type === tokTypes.dot) dot = from + token.start;
  }
  return dot;
}

/** `__timelines["from"]` or `__timelines.from`. */
function memberKeyEdit(node: AstNode, composition: Rename, script: string): Edit | null {
  if (node.type !== "MemberExpression" || !isTimelinesRef(node.object)) return null;
  const key = node.property as KeyNode;
  if (node.computed && key.value === composition.from)
    return { start: key.start, end: key.end, text: JSON.stringify(composition.to) };
  if (node.computed || key.name !== composition.from) return null;
  const bracket = `[${JSON.stringify(composition.to)}]`;
  if (node.optional) return { start: key.start, end: key.end, text: bracket };
  const dot = findMemberDotOffset(script, (node.object as AstNode).end, key.start);
  return dot >= 0 ? { start: dot, end: key.end, text: bracket } : null;
}

/** `__timelines = { from: tl }` or `{ from }`. */
function objectKeyEdits(node: AstNode, composition: Rename): Edit[] {
  if (node.type !== "AssignmentExpression" || !isTimelinesRef(node.left)) return [];
  const props = (node.right as AstNode & { properties?: AstNode[] }).properties ?? [];
  return props.flatMap((prop) => {
    const key = prop.key as KeyNode | undefined;
    const named =
      key?.value === composition.from || (!prop.computed && key?.name === composition.from);
    if (!key || !named) return [];
    const text = prop.shorthand
      ? `${JSON.stringify(composition.to)}: ${key.name}`
      : JSON.stringify(composition.to);
    return [{ start: key.start, end: key.end, text }];
  });
}

function selectorEdit(node: AstNode, rename: (selector: string) => string): Edit | null {
  if (node.type !== "Literal" || typeof node.value !== "string" || !node.value.includes("#"))
    return null;
  const next = rename(node.value);
  return next === node.value
    ? null
    : { start: node.start, end: node.end, text: JSON.stringify(next) };
}

/** A copied composition's own script: selectors follow the renamed ids, and its timeline registers under `to`. */
function retargetCopiedScript(
  script: string,
  ids: ReadonlyMap<string, string>,
  composition: Rename | null,
): string {
  let ast: unknown;
  try {
    ast = parseJs(script, { ecmaVersion: "latest", sourceType: "script" });
  } catch {
    return script;
  }
  const rename = idRenamer(ids);
  const edits: Edit[] = [];
  walkAst(ast, (node) => {
    const key = composition ? memberKeyEdit(node, composition, script) : null;
    if (key) edits.push(key);
    if (composition) edits.push(...objectKeyEdits(node, composition));
    const selector = selectorEdit(node, rename);
    if (selector) edits.push(selector);
  });
  let result = script;
  for (const edit of edits.sort((x, y) => y.start - x.start))
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  return result;
}

/** `selector` without its `:not(...)` parts, whose ids exclude an element rather than name it. */
function withoutNot(selector: string): string {
  let out = "";
  for (let i = 0; i < selector.length; i++) {
    if (!selector.startsWith(":not(", i)) {
      out += selector[i];
      continue;
    }
    let depth = 0;
    for (i += 4; i < selector.length; i++) {
      if (selector[i] === "(") depth++;
      else if (selector[i] === ")" && --depth === 0) break;
    }
  }
  return out;
}

interface CopyNames {
  ids: ReadonlyMap<string, string>;
  hfIds: ReadonlyMap<string, string>;
}

function hfIdOf(predicate: string): string | null {
  const attr = parseAttributeSelector(predicate);
  return attr?.name === "data-hf-id" && attr.operator === "=" ? attr.value : null;
}

const namingTest = (ids: Iterable<string>, hfIds: Iterable<string>) => {
  const [idSet, hfIdSet] = [new Set(ids), new Set(hfIds)];
  return (selector: string): boolean => {
    const naming = withoutNot(selector);
    let named = selectorIdTokens(naming).some((id) => idSet.has(id));
    replaceSelectorAttributeTokens(naming, (predicate) => {
      named ||= hfIdSet.has(hfIdOf(predicate) ?? "");
      return predicate;
    });
    return named;
  };
};

const copyRenamer = ({ ids, hfIds }: CopyNames) => {
  const rename = idRenamer(ids);
  return (selector: string) =>
    replaceSelectorAttributeTokens(rename(selector), (predicate) => {
      const to = hfIds.get(hfIdOf(predicate) ?? "");
      return to ? `[data-hf-id="${escapeCssAttributeValue(to)}"]` : predicate;
    });
};

interface RightHalf {
  copy: Element;
  timed: Element;
  /** Seconds into the uncut clip. */
  startsAt: number;
}

const CSS_TIME = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?m?s$/i;
const CSS_TIME_MATH = /^(?:calc|min|max|clamp)\(.*\dm?s\b/i;

const CSS_WIDE = /^(?:inherit|unset|revert|revert-layer)$/i;

function earlierBy(seconds: number, delay: string): string {
  if (CSS_WIDE.test(delay)) return delay;
  if (/^initial$/i.test(delay)) return `${-seconds}s`;
  if (!CSS_TIME.test(delay)) return `calc(${delay} - ${seconds}s)`;
  const own = Number.parseFloat(delay) / (/ms$/i.test(delay) ? 1000 : 1);
  return `${roundMs(own - seconds)}s`;
}

/** The delay of each animation in a shorthand (its second time), or null when a `var()` may be one of its times. */
function shorthandDelays(value: string): string[] | null {
  if (CSS_WIDE.test(value)) return null;
  const delays = postcss.list.comma(value).map((animation) => {
    const parts = postcss.list.space(animation);
    const times = parts.filter((part) => CSS_TIME.test(part) || CSS_TIME_MATH.test(part));
    return times[1] ?? (animation.includes("var(") ? null : "0s");
  });
  return delays.every((delay) => delay !== null) ? delays : null;
}

/** The rule's animations play on from `startsAt`, where the cut is, not from their start. */
function playOnFrom(rule: postcss.Rule, startsAt: number): void {
  const declared = rule.nodes.filter((node) => node.type === "decl");
  const isDelay = (decl: postcss.Declaration) => decl.prop.toLowerCase() === "animation-delay";
  const earlier = (delays: string[]) =>
    delays.map((delay) => earlierBy(startsAt, delay)).join(", ");
  for (const [index, decl] of declared.entries()) {
    if (isDelay(decl)) decl.value = earlier(postcss.list.comma(decl.value));
    if (decl.prop.toLowerCase() !== "animation") continue;
    const later = declared.slice(index + 1).filter(isDelay);
    if (later.some((delay) => delay.important || !decl.important)) continue;
    const delays = shorthandDelays(decl.value);
    if (delays) decl.after(decl.clone({ prop: "animation-delay", value: earlier(delays) }));
  }
}

/** The parts of the right half a selector styles. */
function partsOf({ copy }: RightHalf, selector: string): Element[] {
  try {
    return [copy, ...copy.querySelectorAll("*")].filter((el) => el.matches(selector));
  } catch {
    return [];
  }
}

/** Those parts, none when one of them runs on a start of its own. */
function partsOnClockOf(right: RightHalf, selector: string): Element[] {
  const parts = partsOf(right, selector);
  return parts.every((el) => el.closest("[data-start]") === right.timed) ? parts : [];
}

const declares = (rule: postcss.Rule, prop: string) =>
  rule.nodes.some((node) => node.type === "decl" && node.prop.toLowerCase() === prop);

const animates = (rule: postcss.Rule) =>
  rule.nodes.some(
    (node) =>
      node.type === "decl" &&
      /^animation(?:-name)?$/i.test(node.prop) &&
      !/^(?:none|initial)$/i.test(node.value),
  );

const onlyInReducedMotion = ({ parent }: postcss.Rule) =>
  parent?.type === "atrule" &&
  !/\bnot\b/i.test((parent as postcss.AtRule).params) &&
  /prefers-reduced-motion(?!\s*:\s*no-preference)/.test((parent as postcss.AtRule).params);

/** Whether the rule both animates and says when, so that its copy can play on. */
function timesItsAnimation(rule: postcss.Rule): boolean {
  if (!animates(rule)) return false;
  if (declares(rule, "animation-delay")) return true;
  return rule.nodes.some(
    (node) =>
      node.type === "decl" &&
      node.prop.toLowerCase() === "animation" &&
      shorthandDelays(node.value) !== null,
  );
}

interface CopiedRule {
  rule: postcss.Rule;
  selectors: string[];
}

/** The parts whose animation a copied rule plays on, and those whose animation starts again at the cut. */
interface AnimatedParts {
  playingOn: ReadonlySet<Element>;
  restarting: ReadonlySet<Element>;
  plays: (rule: postcss.Rule, selector: string) => boolean;
}

/** Whether a copied rule's delay moves for the parts this selector styles. */
function moves(
  rule: postcss.Rule,
  selector: string,
  right: RightHalf,
  { playingOn, restarting, plays }: AnimatedParts,
): boolean {
  if (timesItsAnimation(rule)) return plays(rule, selector);
  if (!declares(rule, "animation-delay")) return false;
  const parts = partsOnClockOf(right, selector);
  return (
    parts.some((part) => playingOn.has(part)) &&
    !parts.some((part) => restarting.has(part) && !playingOn.has(part))
  );
}

function rulesForCopy(
  { rule, selectors }: CopiedRule,
  right: RightHalf,
  parts: AnimatedParts,
): postcss.Rule[] {
  const playing = selectors.filter((sel) => moves(rule, sel, right, parts));
  const others = selectors.filter((sel) => !playing.includes(sel));
  const copies = [others, playing].filter((sels) => sels.length > 0);
  return copies.map((sels) => {
    const copied = rule.clone({ selectors: sels });
    if (sels === playing) playOnFrom(copied, right.startsAt);
    return copied;
  });
}

const INLINE_ANIMATION = "[style*='animation' i]";

function animatedParts(
  right: RightHalf,
  animating: CopiedRule[],
  plays: AnimatedParts["plays"],
): AnimatedParts {
  const all = animating.flatMap(({ rule, selectors }) =>
    selectors.map((sel) => ({ parts: partsOf(right, sel), plays: plays(rule, sel) })),
  );
  const inline = partsOf(right, INLINE_ANIMATION);
  return {
    plays,
    playingOn: new Set(all.flatMap((one) => (one.plays ? one.parts : []))),
    restarting: new Set([...inline, ...all.flatMap((one) => (one.plays ? [] : one.parts))]),
  };
}

function parsedCss(css: string): postcss.Root | null {
  try {
    return parseCss(css);
  } catch {
    return null;
  }
}

/** The style blocks of the page and its templates, except those the copy brought along. */
function stylesOutside(document: Document, copy: Element): Element[] {
  const styles: Element[] = [];
  walkCompositionDescendants(document, (node) => {
    if (node.tagName.toLowerCase() === "style" && !copy.contains(node)) styles.push(node);
  });
  return styles;
}

/** A delay left as written keeps its parts from playing on, which can leave another one as written too. */
function settledParts(
  right: RightHalf,
  animating: CopiedRule[],
  delaying: CopiedRule[],
  ownDelay: Set<Element>,
  plays: AnimatedParts["plays"],
): AnimatedParts {
  const parts = animatedParts(right, animating, plays);
  const known = ownDelay.size;
  for (const { rule, selectors } of delaying)
    for (const sel of selectors.filter((each) => !moves(rule, each, right, parts)))
      for (const part of partsOf(right, sel)) ownDelay.add(part);
  return ownDelay.size > known ? settledParts(right, animating, delaying, ownDelay, plays) : parts;
}

/** Rules left for a new id by an earlier piece go; then each rule naming a renamed id gets a copy right after it (in
 * the same @media) for just the selectors naming it, its animations playing on from the cut. */
function copyRules(
  document: Document,
  names: CopyNames,
  right: RightHalf,
  rewritten: SplitDone["rewritten"],
) {
  const rename = copyRenamer(names);
  const namesCopy = namingTest(names.ids.values(), names.hfIds.values());
  const namesClip = namingTest(names.ids.keys(), names.hfIds.keys());
  const named = [...names.ids, ...names.hfIds].flat();
  const animating: CopiedRule[] = [];
  const staying = [INLINE_ANIMATION];
  const sheets = stylesOutside(document, right.copy).flatMap((element) => {
    const before = element.textContent ?? "";
    const root =
      before.includes("animation") || named.some((id) => before.includes(id))
        ? parsedCss(before)
        : null;
    const stale: postcss.Rule[] = [];
    const copied: CopiedRule[] = [];
    root?.walkRules((rule) => {
      const naming = rule.selectors.filter(namesClip);
      if (rule.selectors.length > 0 && rule.selectors.every(namesCopy)) {
        stale.push(rule);
        return;
      }
      if (naming.length > 0) copied.push({ rule, selectors: naming.map(rename) });
      if (animates(rule)) animating.push({ rule, selectors: rule.selectors.map(rename) });
      if (declares(rule, "animation-delay") && !onlyInReducedMotion(rule))
        staying.push(...rule.selectors.filter((sel) => !namesClip(sel)));
    });
    return root && stale.length + copied.length > 0
      ? [{ element, before, root, stale, copied }]
      : [];
  });
  const timed = new Set(
    sheets.flatMap(({ copied }) => copied.map(({ rule }) => rule).filter(timesItsAnimation)),
  );
  const ownDelay = new Set(staying.flatMap((sel) => partsOf(right, sel)));
  const plays = (rule: postcss.Rule, sel: string) => {
    const on = timed.has(rule) && namesCopy(sel) ? partsOnClockOf(right, sel) : [];
    return on.length > 0 && !on.some((part) => ownDelay.has(part));
  };
  const delaying = sheets.flatMap(({ copied }) =>
    copied.filter(({ rule }) => declares(rule, "animation-delay") && !animates(rule)),
  );
  const settled = delaying.filter(({ rule }) => !onlyInReducedMotion(rule));
  const parts = settledParts(right, animating, settled, ownDelay, plays);
  for (const { element, before, root, stale, copied } of sheets) {
    for (const rule of stale) rule.remove();
    for (const one of copied) one.rule.after(rulesForCopy(one, right, parts));
    rewritten.push({ element, before });
    element.textContent = root.toString();
  }
}

/** Pairs each node of `el` with the node at the same place in `copy`. */
function pairNodes(el: Element, copy: Element): Array<[Element, Element]> {
  const a = [el, ...el.querySelectorAll("*")];
  const b = [copy, ...copy.querySelectorAll("*")];
  return a.map((node, index) => [node, b[index]!]);
}

/** Gives the copy and everything in it new ids (the copy's own is `newId`); returns old id -> new id. */
function renameCopy(
  document: Document,
  pairs: Array<[Element, Element]>,
  newId: string,
): Map<string, string> {
  const ids = new Map<string, string>();
  const taken = new Set([newId]);
  for (const [index, [node, twin]] of pairs.entries()) {
    twin.removeAttribute("data-hf-id");
    const id = node.getAttribute("id");
    if (index === 0) twin.setAttribute("id", newId);
    if (!id) continue;
    const next = index === 0 ? newId : nextUniqueId(document, `${id}-split`, taken);
    taken.add(next);
    ids.set(id, next);
    twin.setAttribute("id", next);
  }
  return ids;
}

const ID_LIST_ATTRS = new Set([
  "for",
  "headers",
  "list",
  "form",
  "aria-labelledby",
  "aria-describedby",
  "aria-controls",
  "aria-owns",
  "aria-activedescendant",
  "aria-details",
  "aria-errormessage",
  "aria-flowto",
]);

/** References inside the copy to an element inside it (url(#g), href="#g", for, aria-*) follow its new id. */
function pointAtCopy(twin: Element, ids: ReadonlyMap<string, string>): void {
  for (const { name, value } of [...twin.attributes]) {
    let next = value.replace(
      /url\(\s*(["']?)#([^"')\s]+)\1\s*\)/g,
      (all, quote: string, id: string) =>
        ids.has(id) ? `url(${quote}#${ids.get(id)}${quote})` : all,
    );
    if (
      (name === "href" || name === "xlink:href") &&
      value.startsWith("#") &&
      ids.has(value.slice(1))
    )
      next = `#${ids.get(value.slice(1))}`;
    if (ID_LIST_ATTRS.has(name))
      next = value
        .split(/(\s+)/)
        .map((part) => ids.get(part) ?? part)
        .join("");
    if (next !== value) twin.setAttribute(name, next);
  }
}

/** An inline composition's copy defines a composition of its own; a mount of another one keeps its id. */
function renameCopiedComposition(document: Document, el: Element, copy: Element): Rename | null {
  const from = el.getAttribute("data-composition-id");
  if (!from || mountsComposition(document, el, from)) return null;
  const used = allCompositionIds(document);
  let to = `${from}-split`;
  for (let n = 2; used.has(to); n++) to = `${from}-split-${n}`;
  copy.setAttribute("data-composition-id", to);
  return { from, to };
}

function playbackAttribute(timed: Element): string | null {
  if (timed.hasAttribute("data-playback-start")) return "data-playback-start";
  if (timed.hasAttribute("data-media-start")) return "data-media-start";
  if (timed.matches("[data-composition-src], [data-composition-id]")) return "data-playback-start";
  return timed.matches("audio, video") ? "data-media-start" : null;
}

function inPointAfter(timed: Element, seconds: number, range?: SplitRange) {
  const attr = playbackAttribute(timed);
  if (!attr) return null;
  const read = (name: string) => timed.getAttribute(name);
  const inPoint =
    timed.getAttribute(attr) !== null ? readMediaOffsetSeconds(read) : (range?.playbackStart ?? 0);
  const rate = resolveRateSpec(
    read(HF_AUDIO_AUTOMATION_ATTR),
    readPlaybackRate(read, range?.playbackRate),
  );
  return { attr, inPoint, next: roundMs(inPoint + sourceTimeAt(rate, seconds)) };
}

/** Two views over the same media: the left half gets an explicit in-point, the right half plays on from it. */
function continuePlayback(
  timed: Element,
  copyTimed: Element,
  left: number,
  range?: SplitRange,
): void {
  const playback = inPointAfter(timed, left, range);
  if (!playback) return;
  const { attr, inPoint, next } = playback;
  const authored = timed.getAttribute(attr);
  if (authored === null || Number(authored) !== inPoint)
    timed.setAttribute(attr, String(roundMs(inPoint)));
  copyTimed.setAttribute(attr, String(next));
}

function shiftAutomation(from: Element, to: Element, seconds: number): void {
  const automation = from.getAttribute(HF_AUDIO_AUTOMATION_ATTR);
  if (!automation) return;
  const shifted = shiftAutomationAttr(automation, from.getAttribute(HF_AUDIO_FX_ATTR), seconds);
  to.setAttribute(HF_AUDIO_AUTOMATION_ATTR, shifted);
}

/** Keeps the content in place in the film as the start moves; false, unchanged, before the media's first frame. */
export function holdContentAtStartTrim(el: Element, delta: number): boolean {
  if (delta === 0) return true;
  const playback = inPointAfter(el, delta);
  if (playback && playback.next < 0) return false;
  if (playback) el.setAttribute(playback.attr, String(playback.next));
  shiftAutomation(el, el, delta);
  return true;
}

function aScriptMaySetVolume(document: Document): boolean {
  let may = false;
  walkCompositionDescendants(document, (node) => {
    if (node.tagName.toLowerCase() !== "script") return;
    const src = node.getAttribute("src");
    const ownFile = !!src && !/^(https?:)?\/\//i.test(src) && !isGsapCoreUrl(src);
    may ||= ownFile || /volume|\bimport\b[^;"'`]*["'`][./]/i.test(node.textContent ?? "");
  });
  return may;
}

const LEVEL_STEP = 0.001;
const MOST_HALVINGS = 12;

/** `lane` capped at `loudest`, times `fade`: a stretch that bends anew is halved until straight lines fit it. */
function fadedPoints(
  lane: HfAutomationLane,
  fade: HfAutomationPoint[],
  loudest: number,
): HfAutomationPoint[] {
  const faded = (t: number) => sampleAutomationLane({ target: lane.target, points: fade }, t);
  const level = (t: number) => Math.min(loudest, sampleAutomationLane(lane, t)) * faded(t);
  const follow = (from: number, to: number, halvings: number): HfAutomationPoint[] => {
    const line = (at: number) => level(from) + (level(to) - level(from)) * at;
    const straight = [0.1, 0.25, 0.5, 0.75, 0.9].every(
      (at) => Math.abs(level(from + (to - from) * at) - line(at)) <= LEVEL_STEP,
    );
    if (straight || halvings === 0) return [{ t: from, v: level(from) }];
    const middle = (from + to) / 2;
    return [...follow(from, middle, halvings - 1), ...follow(middle, to, halvings - 1)];
  };
  const stretch = (from: number, to: number) => {
    const [own, next] = [from, to].map((at) => lane.points.find(({ t }) => t === at));
    const capped = Math.max(own?.v ?? 0, next?.v ?? 0) > loudest;
    const whole = own && next && !capped && faded(from) === faded(to);
    return whole ? [{ ...own, v: own.v * faded(from) }] : follow(from, to, MOST_HALVINGS);
  };
  const times = [...new Set([...lane.points, ...fade].map(({ t }) => t))].sort((a, b) => a - b);
  const end = times.at(-1)!;
  return [...times.slice(1).flatMap((to, i) => stretch(times[i]!, to)), { t: end, v: level(end) }];
}

/** False where the lane would replace a volume a script sets, or can't be read or written whole. */
function addVolumeLane(el: Element, points: HfAutomationPoint[]): boolean {
  if (aScriptMaySetVolume(el.ownerDocument)) return false;
  const written = el.getAttribute(HF_AUDIO_AUTOMATION_ATTR);
  try {
    const { lanes } = written ? parseAutomation(written) : { lanes: [] };
    // Playback caps the clip's gain times its lane before it fades.
    const gain = clampAudioGain(Number(el.getAttribute("data-volume") ?? 1));
    const loudest = gain > 0 ? MAX_AUDIO_GAIN / gain : Infinity;
    const own = lanes.find((lane) => lane.target === VOLUME_TARGET && lane.points.length > 0);
    const volume = {
      target: VOLUME_TARGET,
      points: own ? fadedPoints(own, points, loudest) : points,
    };
    if (volume.points.length > MAX_AUTOMATION_POINTS) return false;
    const next = [...lanes.filter((lane) => lane.target !== VOLUME_TARGET), volume];
    const automation = { version: HF_AUDIO_AUTOMATION_VERSION, lanes: next };
    el.setAttribute(HF_AUDIO_AUTOMATION_ATTR, serializeAutomation(automation));
    return true;
  } catch {
    return false;
  }
}

/** The fade a cut at `left` runs through, as a lane of the uncut clip. */
function fadeCutAt(left: number, duration: number, fades: AudioFades): HfAutomationPoint[] | null {
  const fadeOutAt = roundMs(duration - fades.fadeOut);
  if (left < fades.fadeIn)
    return [
      { t: 0, v: 0 },
      { t: fades.fadeIn, v: 1 },
    ];
  if (left > fadeOutAt)
    return [
      { t: fadeOutAt, v: 1 },
      { t: duration, v: 0 },
    ];
  return null;
}

function writeFades(el: Element, { fadeIn, fadeOut }: AudioFades): void {
  for (const [attr, seconds] of [
    [HF_AUDIO_FADE_IN_ATTR, fadeIn],
    [HF_AUDIO_FADE_OUT_ATTR, fadeOut],
  ] as const) {
    if (seconds === 0) el.removeAttribute(attr);
    else if (readFadeSeconds(el.getAttribute(attr)) !== seconds)
      el.setAttribute(attr, String(roundMs(seconds)));
  }
}

/** Each half keeps the fade at its outer edge. One the cut runs through becomes a lane, which spans both. */
function splitFades(timed: Element, copyTimed: Element, duration: number, left: number): void {
  if (!timed.matches("audio, video")) return;
  const fades = clampFadesToDuration(readElementFades(timed), duration);
  const { fadeIn, fadeOut } = fades;
  const stillToFade = Math.max(0, fadeIn - left);
  const fadedSoFar = Math.max(0, left - roundMs(duration - fadeOut));
  const cutFade = fadeCutAt(left, duration, fades);
  if (cutFade && addVolumeLane(timed, cutFade)) {
    writeFades(timed, { fadeIn: stillToFade ? 0 : fadeIn, fadeOut: 0 });
    writeFades(copyTimed, { fadeIn: 0, fadeOut: fadedSoFar ? 0 : fadeOut });
    return;
  }
  // Without a lane only one side of the cut can stay near its level: the longer part of the fade.
  const silentAtCut = fadeGain(left, duration, fades) < 0.5;
  writeFades(timed, { fadeIn, fadeOut: silentAtCut ? fadedSoFar : 0 });
  writeFades(copyTimed, { fadeIn: silentAtCut ? stillToFade : 0, fadeOut });
}

function retime(plan: SplitPlan, copyTimed: Element): void {
  const { timed, start, duration, splitTime, startsAfter, range } = plan;
  const left = splitTime - start;
  const track = range?.track != null ? { trackIndex: range.track } : {};
  const rightStart = startsAfter
    ? { ...startsAfter, offset: roundMs(startsAfter.offset + left) }
    : roundMs(splitTime);
  writeClipTiming(copyTimed, { start: rightStart, duration: roundMs(duration - left), ...track });
  continuePlayback(timed, copyTimed, left, range);
  splitFades(timed, copyTimed, duration, roundMs(left));
  shiftAutomation(timed, copyTimed, left);
  writeClipTiming(timed, {
    start: startsAfter ?? roundMs(start),
    duration: roundMs(left),
    ...track,
  });
}

function startReferenceOf(document: Document, clip: RefResolverEl) {
  const start = parseStartExpression(clip.getAttribute("data-start"));
  if (start?.kind !== "reference") return null;
  return { ...start, target: findReferenceTargetEl(document, start.refId, clip) };
}

function followRightHalf(document: Document, timed: Element, copyTimed: Element): void {
  const newId = copyTimed.getAttribute("id");
  if (parseStartExpression(newId)?.kind !== "reference") return;
  walkCompositionDescendants(document, (clip) => {
    const reference = startReferenceOf(document, clip);
    if (reference?.target !== timed) return;
    const written = clip.getAttribute("data-start")!;
    clip.setAttribute(
      "data-start",
      written.replace(reference.refId, () => newId!),
    );
  });
}

/** Whether the markup alone says when `clip` ends; a clip that runs for its media's own length doesn't. */
function endIsWritten(
  document: Document,
  clip: RefResolverEl,
  seen = new Set<RefResolverEl>(),
): boolean {
  if (seen.has(clip)) return false;
  seen.add(clip);
  if (resolveReferencedDuration(document, clip, new Map(), new Set()) === null) return false;
  const reference = startReferenceOf(document, clip);
  return !reference || (!!reference.target && endIsWritten(document, reference.target, seen));
}

function hasValidStartChain(document: Document, clip: RefResolverEl): boolean {
  const scope = compositionScopeOf(clip);
  const seen = new Set<RefResolverEl>();
  for (let node: RefResolverEl | null = clip; node && !seen.has(node); ) {
    if (compositionScopeOf(node) !== scope) return false;
    seen.add(node);
    const raw = node.getAttribute("data-start");
    const start = parseStartExpression(raw);
    if (!start) return !raw?.trim();
    if (start.kind === "absolute") return start.value >= 0;
    node = findReferenceTargetEl(document, start.refId, node);
  }
  return false;
}

function writtenDuration(clip: RefResolverEl): number {
  return Math.max(0, parseNumeric(clip.getAttribute("data-duration")) ?? 0);
}

function canCombineOffsets(
  document: Document,
  upstream: RefResolverEl,
  upstreamOffset: number,
  afterTargetStart: number,
): boolean {
  // Dropping the intermediate clamp is safe if it cannot engage or the final clamp absorbs it.
  if (afterTargetStart <= 0 || upstreamOffset >= 0) return true;
  const startBound = resolveReferencedStart(document, upstream, new Map(), new Set());
  return startBound + writtenDuration(upstream) + upstreamOffset >= 0;
}

function retargetStart(
  document: Document,
  clip: Element,
  reference: NonNullable<ReturnType<typeof startReferenceOf>>,
  leaving: ReadonlySet<RefResolverEl>,
): string | null {
  if (!hasValidStartChain(document, clip)) return null;
  let { target, refId, offset } = reference;
  while (target && leaving.has(target)) {
    const duration = writtenDuration(target);
    const upstream = startReferenceOf(document, target);
    if (duration === 0 || !upstream?.target) return null;

    const afterTargetStart = duration + offset;
    if (!canCombineOffsets(document, upstream.target, upstream.offset, afterTargetStart))
      return null;
    offset = upstream.offset + afterTargetStart;
    ({ target, refId } = upstream);
  }

  const roundedOffset = roundMs(offset);
  return Number.isFinite(roundedOffset)
    ? serializeStartReference({ kind: "reference", refId, offset: roundedOffset })
    : null;
}

/** Preserve followers' timing before their targets are removed. */
export function settleClipsTimedFrom(document: Document, leaving: Iterable<Element>): void {
  const targets = new Set<RefResolverEl>(leaving);
  const updates: Array<[Element, string]> = [];
  walkCompositionDescendants(document, (clip) => {
    const reference = startReferenceOf(document, clip);
    if (!reference?.target || !targets.has(reference.target) || targets.has(clip)) return;
    const start = endIsWritten(document, reference.target)
      ? String(roundMs(resolveReferencedStart(document, clip, new Map(), new Set())))
      : retargetStart(document, clip, reference, targets);
    if (start !== null) updates.push([clip, start]);
  });
  for (const [clip, start] of updates) clip.setAttribute("data-start", start);
}

function hfIdNames(pairs: Array<[Element, Element]>): Map<string, string> {
  const names = new Map<string, string>();
  for (const [node, twin] of pairs) {
    const from = node.getAttribute("data-hf-id");
    const to = twin.getAttribute("data-hf-id");
    if (from && to) names.set(from, to);
  }
  return names;
}

/** A tween's selector on the right half: the same selector naming the copy's ids and data-hf-ids, else null. */
function rightHalfSelectorFor(names: CopyNames) {
  const rename = copyRenamer(names);
  return (selector: string): string | null => {
    const next = rename(selector);
    return next === selector ? null : next;
  };
}

/** Splits the tweens of `el`'s composition at the cut, handing the right half's to the copy. */
function splitTweens(
  document: Document,
  plan: SplitPlan,
  ids: { originalId: string | null; newId: string },
  rightHalfSelector: (selector: string) => string | null,
  rewritten: SplitDone["rewritten"],
): string[] {
  const scriptEl = compositionScriptOf(document, plan.el);
  const script = scriptEl?.textContent ?? "";
  if (!scriptEl || !script) return [];
  const split = splitAnimationsInScript(script, {
    originalId: ids.originalId ?? ids.newId,
    newId: ids.newId,
    splitTime: plan.splitTime,
    elementStart: plan.start,
    elementDuration: plan.duration,
    rightHalfSelector,
  });
  if (split.script !== script) {
    rewritten.push({ element: scriptEl, before: script });
    scriptEl.textContent = syncPositionHoldsBeforeKeyframes(split.script, script);
  }
  return split.skippedSelectors;
}

function idScopeOf(el: Element): Element {
  let outer = el;
  while (outer.parentElement) outer = outer.parentElement;
  return el.closest("body") ?? el.closest("template") ?? outer;
}

/** Cuts `plan.el` in two: it keeps the left half, a copy after it plays the right half. Every id in the copy is
 * new, and its rules, its tweens and an inline composition's timeline follow it. */
export function applySplit(
  document: Document,
  plan: SplitPlan,
  newIdBase?: string | null,
): SplitDone {
  const { el } = plan;
  const rewritten: SplitDone["rewritten"] = [];
  const originalId = el.getAttribute("id");
  const newId = nextUniqueId(document, newIdBase ?? `${originalId || "clip"}-split`);
  const copy = el.cloneNode(true) as Element;
  const pairs = pairNodes(el, copy);
  const ids = renameCopy(document, pairs, newId);
  if (ids.size > 0) for (const [, twin] of pairs) pointAtCopy(twin, ids);
  const composition = renameCopiedComposition(document, el, copy);
  for (const script of copy.querySelectorAll("script"))
    script.textContent = retargetCopiedScript(script.textContent ?? "", ids, composition);
  const timed = plan.timedMediaSelector ? copy.querySelector(plan.timedMediaSelector)! : copy;
  retime(plan, timed);
  el.after(copy);
  followRightHalf(document, plan.timed, timed);
  assignHfIds(idScopeOf(el), document);
  const names = { ids, hfIds: hfIdNames(pairs) };
  const startsAt = roundMs(plan.splitTime - plan.start);
  copyRules(document, names, { copy, timed, startsAt }, rewritten);
  const rightHalf = rightHalfSelectorFor(names);
  const skippedSelectors = splitTweens(document, plan, { originalId, newId }, rightHalf, rewritten);
  return { rightHalf: copy, newId, originalId, rewritten, skippedSelectors };
}
