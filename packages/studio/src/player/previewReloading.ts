import { thumbnailScheduler } from "./lib/thumbnailScheduler";

let reloading = false;
let reloadRequested = false;
let reloadSince = 0;
const openWrites = new Set<{ since: number }>();
let changes = 0;
export const previewChangesOutsideTextSaves = (): number => changes;
let reloadGivenUp = false;

const reloadOpen = () => reloading || reloadRequested;
const noteIdle = () => {
  if (!reloadOpen()) reloadGivenUp = false;
  globalThis.document?.documentElement.toggleAttribute(
    "data-preview-changing",
    isPreviewChanging(),
  );
};

const noteNewReload = () => {
  reloadSince = performance.now();
  reloadGivenUp = false;
};

/** Stops counting what has been open for `ms` (a save that never returns); a newer change still counts. */
export function giveUpOnPreviewChange(ms: number): void {
  const openedBy = performance.now() - ms;
  reloadGivenUp ||= reloadOpen() && reloadSince <= openedBy;
  for (const write of openWrites) if (write.since <= openedBy) openWrites.delete(write);
  noteIdle();
}

export function setPreviewReloading(next: boolean): void {
  if (next) changes += 1;
  if (next) noteNewReload();
  reloading = next;
  thumbnailScheduler.setPreviewReloading(next);
  noteIdle();
}

/** Studio asked for a reload that has not begun yet; `previewReloadBegun` closes that gap. */
export function requestPreviewReload(): void {
  changes += 1;
  noteNewReload();
  reloadRequested = true;
  noteIdle();
}

export function previewReloadBegun(): void {
  reloadRequested = false;
  noteIdle();
}

/** A script write, scene swap or history step counts from its send until its preview update is applied, or it fails. */
export async function whilePreviewApplies<T>(apply: () => Promise<T>): Promise<T> {
  const write = { since: performance.now() };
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
  return openWrites.size > 0 || (reloadOpen() && !reloadGivenUp);
}
