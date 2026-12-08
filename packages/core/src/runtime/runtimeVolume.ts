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
