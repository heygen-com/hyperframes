import { createRuntimeStartTimeResolver } from "@hyperframes/core/runtime/start-resolver";
import { walkCompositionDescendants } from "@hyperframes/parsers/hf-ids";
import { findPageCompositionRoot } from "@hyperframes/parsers/sub-composition-validity";
import { escapeCssAttrValue, querySelectorAllWithTemplates } from "./sourceMutation.js";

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

function hasSeveralScenes(document: Document): boolean {
  let scenes = 0;
  walkCompositionDescendants(document, (el) => {
    if (el.hasAttribute("data-composition-id")) scenes++;
  });
  return scenes > 1;
}

/** A start such as `intro + 2` can depend on a length the file does not state. */
function hasPlainStarts(el: Element): boolean {
  for (let up = el.parentElement; up; up = up.parentElement)
    if (Number.isNaN(Number(up.getAttribute("data-start")))) return false;
  return true;
}

export interface ClipRetime {
  targetSelector: string | readonly string[];
  /** The clip's `data-hf-id`, which tells it from another clip with the same `id`. */
  hfId?: string;
  oldStart?: number;
  newStart?: number;
}

const nameOf = ({ targetSelector }: ClipRetime): string | undefined =>
  typeof targetSelector === "string" ? targetSelector : targetSelector?.[0];

function findClip(document: Document, { hfId }: ClipRetime, name: string) {
  const named = firstMatch(document, name);
  const byHfId = `[data-hf-id="${escapeCssAttrValue(hfId ?? "")}"]`;
  const clip = (hfId && firstMatch(document, byHfId)) || named;
  return clip && { clip, targetSelector: clip === named ? name : [name, byHfId] };
}

/** A scene inside the clip counts from the clip; one elsewhere can hold a clip of its own with the same name. */
const isOfAnotherClip = (holder: Element, clip: Element, name: string): boolean =>
  clip.contains(holder) || (!holder.contains(clip) && firstMatch(holder, name) !== undefined);

/** A clip's retime in a script's own time; null for a script that does not count along with the clip. */
export function clipRetimesByScript(document: Document) {
  const player = createRuntimeStartTimeResolver({
    documentRef: document,
    includeAuthoredTimingAttrs: true,
  });
  const film = findPageCompositionRoot(document) ?? firstMatch(document, COMPOSITION);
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
  let severalScenes: boolean | undefined;
  return <T extends ClipRetime>(retime: T, script: Element): T | null => {
    const name = nameOf(retime);
    if (!name) return retime;
    severalScenes ??= hasSeveralScenes(document);
    if (!severalScenes)
      return ifValidSelector(() => sceneOf(script)?.closest(name)) ? null : retime;
    const found = findClip(document, retime, name);
    if (!found) return retime;
    const holder = script.parentElement?.closest(`${COMPOSITION}, template`);
    if (holder && isOfAnotherClip(holder, found.clip, name)) return null;
    return inTimeOf(script, { ...retime, targetSelector: found.targetSelector }, found.clip);
  };
}
