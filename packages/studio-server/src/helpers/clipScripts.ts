import { createRuntimeStartTimeResolver } from "@hyperframes/core/runtime/start-resolver";
import { clipQueryRoot } from "@hyperframes/parsers/gsap-writer-acorn";
import { findTimelineScript } from "@hyperframes/parsers/gsap-parser-acorn";
import { findPageCompositionRoot } from "@hyperframes/parsers/sub-composition-validity";
import { escapeCssAttrValue } from "./sourceMutation.js";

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

const REGISTERS = /__timelines(?:\.(\w+)|\[\s*["'`]([^"'`]+)["'`]\s*\])\s*(?:\?\?|\|\|)?=(?!=)/g;
const registeredIds = (script: Element) =>
  new Set(Array.from((script.textContent ?? "").matchAll(REGISTERS), ([, dot, key]) => dot ?? key));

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
    const ids = registeredIds(script).size;
    const keyIsUnread = ids === 0 && scene === film && script.textContent?.includes("__timelines");
    // With several timelines registered, which one an animation is on is not known here.
    const countsFrom = ids > 1 ? null : scene;
    return { scene, keyIsUnread, countsFrom, root: [scriptQueryRoot(script)] };
  });

  const hasOwnScript = cached((scene: Element | null) =>
    matchesIn(roots, "script:not([src])").some(
      (script) => scriptScene(script) === scene && findTimelineScript([script]),
    ),
  );

  /** An unread key can be the clip's scene's, unless that scene has a script of its own. */
  const countsFromFor = (script: Element, clip: Element): Element | null => {
    const { keyIsUnread, countsFrom } = factsOf(script);
    return keyIsUnread && !hasOwnScript(sceneOf(clip)) ? null : countsFrom;
  };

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
    const { scene } = factsOf(script);
    if (scenes.length < 2) return ifValidSelector(() => scene?.closest(name)) ? null : retime;
    const clip = clipOf(retime);
    if (!clip) return retime;
    if (scene && clip.contains(scene)) return null;
    const targetSelector = nameFor(script, name, clip);
    return targetSelector
      ? inTimeOf(countsFromFor(script, clip), { ...retime, targetSelector }, clip)
      : null;
  };
}
