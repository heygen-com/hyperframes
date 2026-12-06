// Imported dynamically: registering the element throws under SSR. Kicked at module load so the chunk is in flight
// before the shell's first layout. A rejection clears the memo so one failure does not poison later mounts; the
// browser's module map still caches a failed fetch, so full recovery is a page reload.
let playerModule: Promise<unknown> | null = null;

export function loadPlayerModule(): Promise<unknown> {
  playerModule ??= import("@hyperframes/player").catch((err: unknown) => {
    playerModule = null;
    throw err;
  });
  return playerModule;
}

if (typeof window !== "undefined") void loadPlayerModule().catch(() => {});

/** A failed registration is loaded again by the next attempt, never left to mount an undefined element. */
export const afterRegistration = <T>(read: T | Promise<T>) =>
  customElements.get("hyperframes-player") ? read : loadPlayerModule().then(() => read);
