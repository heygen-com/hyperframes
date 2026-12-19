import { createRuntimeStartTimeResolver } from "@hyperframes/core/runtime/start-resolver";
import { querySelectorAllWithTemplates } from "./sourceMutation.js";

const COMPOSITION = "[data-composition-id]";
const sceneOf = (el: Element) => el.parentElement?.closest(COMPOSITION) ?? null;

function ifValidSelector<T>(find: () => T): T | undefined {
  try {
    return find();
  } catch {
    return undefined;
  }
}

const firstMatch = (root: Document | Element, selector: string): Element | undefined =>
  ifValidSelector(() => querySelectorAllWithTemplates(root, selector)[0]);

interface ClipRetime {
  targetSelector: string;
  oldStart?: number;
  newStart?: number;
}

/** A clip's retime in a script's own time; null for a script of a scene inside the clip, whose zero moves with it. */
export function clipRetimesByScript(document: Document) {
  const player = createRuntimeStartTimeResolver({
    documentRef: document,
    includeAuthoredTimingAttrs: true,
  });
  const film = firstMatch(document, COMPOSITION);
  const zeroOf = (el: Element) =>
    sceneOf(el) || !film
      ? player.resolveHostStartForElement(el)
      : player.resolveStartForElement(film);
  const inTimeOf = <T extends ClipRetime>(script: Element, retime: T, clip: Element): T => {
    const { oldStart, newStart } = retime;
    if (oldStart === undefined || newStart === undefined || sceneOf(script) === sceneOf(clip))
      return retime;
    const by = zeroOf(clip) - zeroOf(script);
    return { ...retime, oldStart: oldStart + by, newStart: newStart + by };
  };
  let hasScenes: boolean | undefined;
  return <T extends ClipRetime>(retime: T, script: Element): T | null => {
    const { targetSelector } = retime;
    const scene = sceneOf(script);
    if (!targetSelector) return retime;
    if (ifValidSelector(() => scene?.closest(targetSelector))) return null;
    hasScenes ??= querySelectorAllWithTemplates(document, COMPOSITION).length > 1;
    const clip = hasScenes && firstMatch(document, targetSelector);
    if (!clip) return retime;
    const isOfTwin = scene && (firstMatch(scene, targetSelector) ?? clip) !== clip;
    return isOfTwin ? null : inTimeOf(script, retime, clip);
  };
}
