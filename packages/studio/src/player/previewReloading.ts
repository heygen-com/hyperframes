import { thumbnailScheduler } from "./lib/thumbnailScheduler";

let reloading = false;
let reloadRequested = false;
const openWrites = new Set<symbol>();
let changes = 0;
export const previewChangesOutsideTextSaves = (): number => changes;
// A press gave up on the change in progress (a save that never returns); later ones do not wait on it again.
let givenUp = false;

const reloadOpen = () => reloading || reloadRequested;
const noteIdle = () => {
  if (!reloadOpen()) givenUp = false;
  globalThis.document?.documentElement.toggleAttribute(
    "data-preview-changing",
    isPreviewChanging(),
  );
};

export function giveUpOnPreviewChange(): void {
  givenUp = reloadOpen();
  openWrites.clear();
  noteIdle();
}

export function setPreviewReloading(next: boolean): void {
  if (next) changes += 1;
  reloading = next;
  thumbnailScheduler.setPreviewReloading(next);
  noteIdle();
}

/** Studio asked for a reload that has not begun yet; `previewReloadBegun` closes that gap. */
export function requestPreviewReload(): void {
  changes += 1;
  reloadRequested = true;
  noteIdle();
}

export function previewReloadBegun(): void {
  reloadRequested = false;
  noteIdle();
}

/** A script write, scene swap or history step counts from its send until its preview update is applied, or it fails. */
export async function whilePreviewApplies<T>(apply: () => Promise<T>): Promise<T> {
  const write = Symbol();
  openWrites.add(write);
  noteIdle();
  try {
    return await apply();
  } finally {
    openWrites.delete(write);
    noteIdle();
  }
}

export function whileScriptWrites<T>(write: () => Promise<T>): Promise<T> {
  changes += 1;
  return whilePreviewApplies(write);
}

/** The one owner of "the preview is about to change": a canvas press waits for it. */
export function isPreviewChanging(): boolean {
  return openWrites.size > 0 || (reloadOpen() && !givenUp);
}
