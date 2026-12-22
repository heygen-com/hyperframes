const writtenByRuntime = new WeakMap<HTMLMediaElement, number>();

/** The one way the runtime sets an element's volume, so a write it did not make can be told apart. */
export function setRuntimeVolume(el: HTMLMediaElement, volume: number): void {
  el.volume = volume;
  writtenByRuntime.set(el, el.volume);
}

export function volumeChangedOutsideRuntime(el: HTMLMediaElement): boolean {
  const last = writtenByRuntime.get(el);
  return last !== undefined && Math.abs(el.volume - last) > 1e-4;
}

const lockedVolumes = new WeakMap<HTMLMediaElement, boolean>();

/** iPhones play every element at full volume whatever a page sets, and soon read it back as 1. Muting still works. */
export function isVolumeLocked(el: HTMLMediaElement): boolean {
  const known = lockedVolumes.get(el);
  if (known !== undefined) return known;
  let locked = false;
  try {
    locked = el.matches(":volume-locked");
  } catch {
    // A browser that does not know the selector has no lock.
  }
  lockedVolumes.set(el, locked);
  return locked;
}
