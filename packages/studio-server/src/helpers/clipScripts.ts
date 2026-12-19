import { createRuntimeStartTimeResolver } from "@hyperframes/core/runtime/start-resolver";
import { clipQueryRoot } from "@hyperframes/parsers/gsap-writer-acorn";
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

/** Where a script's animations look up their targets: a scene's own script stays inside it. */
export function scriptQueryRoot(script: Element): ParentNode {
  const scene = sceneOf(script);
  return scene && sceneOf(scene) ? scene : clipQueryRoot(script);
}

/** A start such as `intro + 2` can depend on a length the file does not state. */
function hasPlainStarts(el: Element): boolean {
  for (let up = el.parentElement; up; up = up.parentElement)
    if (Number.isNaN(Number(up.getAttribute("data-start")))) return false;
  return true;
}

export interface ClipRetime {
  targetSelector: string;
  /** The clip's `data-hf-id`, which tells it from another clip with the same `id`. */
  hfId?: string;
  oldStart?: number;
  newStart?: number;
}

/** A clip's retime in a script's own time; null for a script that does not count along with the clip. */
export function clipRetimesByScript(document: Document) {
  const roots = [document, ...document.querySelectorAll("template")];
  const player = createRuntimeStartTimeResolver({
    documentRef: document,
    includeAuthoredTimingAttrs: true,
  });
  const film = findPageCompositionRoot(document) ?? matchesIn(roots, COMPOSITION)[0];
  const zeroOf = (el: Element) =>
    sceneOf(el) || !film
      ? player.resolveHostStartForElement(el)
      : player.resolveStartForElement(film);
  const inTimeOf = <T extends ClipRetime>(script: Element, retime: T, clip: Element): T | null => {
    const { oldStart, newStart } = retime;
    if (oldStart === undefined || newStart === undefined || sceneOf(script) === sceneOf(clip))
      return retime;
    if (!hasPlainStarts(clip) || !hasPlainStarts(script)) return null;
    const by = zeroOf(clip) - zeroOf(script);
    return { ...retime, oldStart: oldStart + by, newStart: newStart + by };
  };
  const clipOf = ({ targetSelector, hfId }: ClipRetime): Element | undefined =>
    (hfId && matchesIn(roots, byHfId(hfId))[0]) || matchesIn(roots, targetSelector)[0];
  const nameIn = (script: Element, name: string, clip: Element): string => {
    const here = matchesIn([scriptQueryRoot(script)], name);
    const named = here.length > 0 ? here : matchesIn(roots, name).slice(0, 1);
    return named.every((el) => el === clip) ? name : byHfId(clip.getAttribute("data-hf-id") ?? "");
  };
  const hasScenes = matchesIn(roots, COMPOSITION).length > 1;
  return <T extends ClipRetime>(retime: T, script: Element): T | null => {
    const { targetSelector } = retime;
    if (!targetSelector) return retime;
    if (ifValidSelector(() => sceneOf(script)?.closest(targetSelector)) && !hasScenes) return null;
    const clip = hasScenes && clipOf(retime);
    if (!clip) return retime;
    const holder = script.parentElement?.closest(`${COMPOSITION}, template`);
    if (holder && clip.contains(holder)) return null;
    const own = { ...retime, targetSelector: nameIn(script, targetSelector, clip) };
    return inTimeOf(script, own, clip);
  };
}
