import { HF_HELD_POSTER_ATTR } from "../compiler/mediaRenderIds.js";
import { withoutAssetRevision } from "../previewProxyBox";

/** Media elements swapped to their proxy, each with the src attribute it had before the swap. */
export const swappedElements = new WeakMap<Element, string | null>();

/** Media elements the runtime opened at their in-point: the src the author wrote, the one written in its
 * place (null while the clip is held with no src until it is due), and whether it is held again when idle. */
type InPointRecord = { authored: string; written: string | null; holdsWhenIdle: boolean };
const openedAtInPoint = new WeakMap<Element, InPointRecord>();
export const inPointOf = (el: Element) => openedAtInPoint.get(el);
export const heldForCopy = new WeakMap<Element, InPointRecord | undefined>();

export function recordOpenedAtInPoint(
  el: Element,
  authored: string,
  written: string | null,
  holdsWhenIdle = openedAtInPoint.get(el)?.holdsWhenIdle ?? false,
): void {
  openedAtInPoint.set(el, { authored, written, holdsWhenIdle });
}

/** True for a clip the runtime holds whenever it is not due, while its src is still the runtime's. */
export function holdsWhenIdle(el: Element): boolean {
  return isOpenedAtInPoint(el) && openedAtInPoint.get(el)!.holdsWhenIdle;
}

/** True while the src is still the one the runtime wrote: a script or binding that sets another ends it. */
function isOpenedAtInPoint(el: Element): boolean {
  const record = openedAtInPoint.get(el);
  return record !== undefined && record.written === el.getAttribute("src");
}

export function isHeldUntilDue(el: Element): boolean {
  return isOpenedAtInPoint(el) && openedAtInPoint.get(el)!.written === null;
}

/** The src the author wrote for a clip the runtime opened or holds. */
export function authoredSrcOf(el: Element): string | null {
  return openedAtInPoint.get(el)?.authored ?? null;
}

export function unproxiedSrc(el: Element): string | null {
  const src = swappedElements.has(el)
    ? (swappedElements.get(el) ?? null)
    : isOpenedAtInPoint(el)
      ? openedAtInPoint.get(el)!.authored
      : el.getAttribute("src");
  // The preview stamps a changed asset's URL; every reader of the authored address compares it to a project path.
  return src === null ? null : withoutAssetRevision(src);
}

/** Videos showing a still of their last frame as poster across a copy swap: the poster they had before, and when. */
export const heldPosters = new WeakMap<Element, { poster: string | null; since: number }>();

export function unheldPoster(el: Element): string | null {
  const poster = heldPosters.has(el)
    ? (heldPosters.get(el)?.poster ?? null)
    : (el.getAttribute(HF_HELD_POSTER_ATTR) ?? el.getAttribute("poster"));
  return poster === null ? null : withoutAssetRevision(poster);
}

const STILL_STANDS_IN_MS = 2000;

/** The video shows a still while its new copy loads, so the film need not wait for it. */
export function stillStandsIn(el: Element): boolean {
  const held = heldPosters.get(el);
  return held !== undefined && performance.now() - held.since < STILL_STANDS_IN_MS;
}

const choosingItsSource = new WeakSet<Element>();
/** Held, or just given its address: the browser reads as "no source", yet that is not a failed clip. */
export const isChoosingItsSource = (el: Element): boolean =>
  isHeldUntilDue(el) || (choosingItsSource.has(el) && el.hasAttribute("src"));
const hasChosen = ({ target }: Event) => choosingItsSource.delete(target as Element);
export function noteNewAddress(el: Element): void {
  choosingItsSource.add(el);
  el.addEventListener("loadstart", hasChosen, { once: true });
}
