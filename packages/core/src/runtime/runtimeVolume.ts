/** The volume the runtime last wrote to each element, from any of its writers. */
const written = new WeakMap<HTMLMediaElement, number>();

/** The one way the runtime sets an element's volume, so a write it did not make can be told apart. */
export function setRuntimeVolume(el: HTMLMediaElement, volume: number): void {
  el.volume = volume;
  written.set(el, el.volume);
}

/** True when something other than the runtime changed `el.volume` since the runtime's last write. */
export function volumeChangedOutsideRuntime(el: HTMLMediaElement): boolean {
  const last = written.get(el);
  return last !== undefined && Math.abs(el.volume - last) > 1e-4;
}
