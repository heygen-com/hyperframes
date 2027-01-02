import { escapeCssIdentifier } from "@hyperframes/core/compiler/selector-id-tokens";
import { createRuntimeStartTimeResolver } from "@hyperframes/core/runtime/start-resolver";
import { findTimelineScript, soleTimelineId } from "@hyperframes/parsers/gsap-parser-acorn";
import {
  clipQueryRoot,
  shiftClipTweensSafely,
  type LeftBehindTween,
} from "@hyperframes/parsers/gsap-writer-acorn";
import { findPageCompositionRoot } from "@hyperframes/parsers/sub-composition-validity";
import {
  escapeCssAttrValue,
  findTargetElement,
  parseSourceDocument,
  serializeSourceDocument,
  type SourceMutationTarget,
} from "./sourceMutation.js";

const COMPOSITION = "[data-composition-id]";
const sceneOf = (el: Element) => el.parentElement?.closest(COMPOSITION) ?? null;

function ifValidSelector<T>(find: () => T): T | undefined {
  try {
    return find();
  } catch {
    return undefined;
  }
}

const matchesIn = (roots: readonly ParentNode[], selector: string): Element[] =>
  ifValidSelector(() => roots.flatMap((root) => [...root.querySelectorAll(selector)])) ?? [];

const byHfId = (hfId: string) => `[data-hf-id="${escapeCssAttrValue(hfId)}"]`;

const rootsOf = (document: Document) => [document, ...document.querySelectorAll("template")];

export const escapeScriptEndTags = (code: string) => code.replace(/<\/(script)/gi, "<\\/$1");

export const inlineScripts = (document: Document): Element[] =>
  rootsOf(document).flatMap((root) => Array.from(root.querySelectorAll("script:not([src])")));

const REGISTERS = /__timelines(?:\.(\w+)|\[\s*["'`]([^"'`]+)["'`]\s*\])\s*=(?!=)/g;
function registeredIds(script: Element): Set<string> {
  const code = script.textContent ?? "";
  const written = Array.from(code.matchAll(REGISTERS), ([, dot, key]) => dot ?? key!);
  return new Set(written.length > 0 ? written : [soleTimelineId(code)].filter((id) => id !== null));
}

/** The scene a script's timeline is registered for, wherever its tag sits, else the one around the tag. */
function scriptScene(script: Element): Element | null {
  const [key, ...more] = registeredIds(script);
  if (!key || more.length > 0) return sceneOf(script);
  const named = matchesIn(rootsOf(script.ownerDocument), COMPOSITION).filter(
    (el) => el.getAttribute("data-composition-id") === key,
  );
  return named.length === 1 ? named[0]! : sceneOf(script);
}

/** Where a script's animations look up their targets: a scene's own script stays inside it. */
export function scriptQueryRoot(script: Element): ParentNode {
  const scene = scriptScene(script);
  return scene && sceneOf(scene) ? scene : clipQueryRoot(script);
}

/** A start such as `intro + 2` can depend on a length the file does not state. */
function hasPlainStart(scene: Element | null): boolean {
  for (let el = scene; el; el = el.parentElement)
    if (Number.isNaN(Number(el.getAttribute("data-start")))) return false;
  return true;
}

function cached<K, V>(find: (key: K) => V): (key: K) => V {
  const found = new Map<K, V>();
  return (key) => {
    if (!found.has(key)) found.set(key, find(key));
    return found.get(key) as V;
  };
}

export interface ClipRetime {
  targetSelector: string;
  hfId?: string;
  oldStart?: number;
  newStart?: number;
}

/** A clip's retime in a script's own time; null for a script that does not count along with the clip. */
export function clipRetimesByScript(document: Document) {
  const roots = rootsOf(document);
  const scenes = matchesIn(roots, COMPOSITION);
  const film = findPageCompositionRoot(document) ?? scenes[0] ?? null;
  const player = createRuntimeStartTimeResolver({
    documentRef: document,
    includeAuthoredTimingAttrs: true,
  });
  const zeroOf = ({ firstElementChild }: Element) =>
    firstElementChild ? player.resolveHostStartForElement(firstElementChild) : 0;

  const inTimeOf = <T extends ClipRetime>(
    to: Element | null,
    retime: T,
    clip: Element,
  ): T | null => {
    const { oldStart, newStart } = retime;
    const from = sceneOf(clip) ?? film;
    if (oldStart === undefined || newStart === undefined || !from || !to || from === to)
      return retime;
    if (!hasPlainStart(from) || !hasPlainStart(to)) return null;
    const by = zeroOf(from) - zeroOf(to);
    return { ...retime, oldStart: oldStart + by, newStart: newStart + by };
  };

  const factsOf = cached((script: Element) => {
    const scene = scriptScene(script) ?? film;
    // With several timelines registered, which one an animation is on is not known here.
    const countsFrom = registeredIds(script).size > 1 ? null : scene;
    return { scene, countsFrom, root: [scriptQueryRoot(script)] };
  });

  const clipOf = cached(
    ({ targetSelector, hfId }: ClipRetime): Element | undefined =>
      (hfId && matchesIn(roots, byHfId(hfId))[0]) || matchesIn(roots, targetSelector)[0],
  );

  const nameFor = (script: Element, name: string, clip: Element) => {
    const { scene, root } = factsOf(script);
    const unique = byHfId(clip.getAttribute("data-hf-id") ?? "");
    if ((matchesIn(root, unique)[0] ?? clip) !== clip) return undefined;
    const here = matchesIn(root, name);
    if (here.includes(clip) && (sceneOf(clip) ?? film) === scene) return name;
    const named = here.length > 0 ? here : matchesIn(roots, name).slice(0, 1);
    return named.every((el) => el === clip) ? name : unique;
  };

  return <T extends ClipRetime>(retime: T, script: Element): T | null => {
    const { targetSelector: name } = retime;
    if (!name) return retime;
    const { scene, countsFrom } = factsOf(script);
    if (scenes.length < 2) return ifValidSelector(() => scene?.closest(name)) ? null : retime;
    const clip = clipOf(retime);
    if (!clip) return retime;
    if (scene && clip.contains(scene)) return null;
    const targetSelector = nameFor(script, name, clip);
    return targetSelector ? inTimeOf(countsFrom, { ...retime, targetSelector }, clip) : null;
  };
}

function describeElement(el: Element): string {
  if (el.id) return `#${el.id}`;
  const hfId = el.getAttribute("data-hf-id");
  if (hfId) return `hf:${hfId}`;
  return `<${el.tagName.toLowerCase()}>`;
}

function sharedOthersText(root: ParentNode, selector: string, clip: Element): string | null {
  const others = matchesIn([root], selector).filter((el) => el !== clip && !clip.contains(el));
  if (others.length === 0) return null;
  const labels = others.slice(0, 2).map(describeElement);
  const rest = others.length - labels.length;
  return rest > 0 ? `${labels.join(", ")} and ${rest} more` : labels.join(", ");
}

function formatTime(seconds: number | undefined): string {
  if (seconds === undefined) return "";
  return ` at ${Math.round(seconds * 1000) / 1000}s`;
}

function formatLeftBehindWarning(item: LeftBehindTween, root: ParentNode, clip: Element): string {
  const name = `\`${item.targetSelector}\`${formatTime(item.resolvedStart)}`;
  if (item.reason === "shared") {
    const others = sharedOthersText(root, item.targetSelector, clip);
    return others
      ? `${name} is shared with ${others} and was not moved`
      : `${name} targets other elements and was not moved`;
  }
  if (item.reason === "relative") {
    const pos = item.implicitPosition ? "implicitly" : JSON.stringify(item.position);
    return `${name} is positioned ${pos} and was not moved`;
  }
  if (item.reason === "timeline") {
    return `${name} was not moved because this timeline has relative timing that could not be pinned`;
  }
  return `${name} has a dynamic time and was not moved`;
}

function shiftScriptTweens(
  script: Element,
  retime: ClipRetime,
  delta: number,
  clip: Element,
  warnings: Set<string>,
): boolean {
  const code = script.textContent ?? "";
  const root = scriptQueryRoot(script);
  const { script: after, leftBehind } = shiftClipTweensSafely(
    code,
    retime.targetSelector,
    delta,
    root,
  );
  for (const item of leftBehind) warnings.add(formatLeftBehindWarning(item, root, clip));
  if (after === code) return false;
  script.textContent = escapeScriptEndTags(after);
  return true;
}

export function shiftClipTweensInHtml(
  source: string,
  target: SourceMutationTarget,
  delta: number,
): { html: string; warnings: string[] } {
  const page = parseSourceDocument(source);
  const clip = findTargetElement(page.document, target);
  if (!clip || delta === 0) return { html: source, warnings: [] };
  const hfId = clip.getAttribute("data-hf-id") ?? undefined;
  if (!clip.id && !hfId) return { html: source, warnings: [] };
  const clipRetime = {
    targetSelector: clip.id ? `#${escapeCssIdentifier(clip.id)}` : byHfId(hfId ?? ""),
    hfId,
  };
  const seenBy = clipRetimesByScript(page.document);
  const warnings = new Set<string>();
  let changed = false;
  for (const script of inlineScripts(page.document)) {
    const retime = findTimelineScript([script]) && seenBy(clipRetime, script);
    if (retime && shiftScriptTweens(script, retime, delta, clip, warnings)) changed = true;
  }
  return { html: changed ? serializeSourceDocument(page) : source, warnings: [...warnings] };
}
