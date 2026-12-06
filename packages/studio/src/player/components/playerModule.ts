// Dynamic, since registering the element throws under SSR; kicked at load to be in flight before first layout.
let playerModule: Promise<unknown> | null = null;

export function loadPlayerModule(): Promise<unknown> {
  playerModule ??= import("@hyperframes/player").catch((err: unknown) => {
    playerModule = null;
    throw err;
  });
  return playerModule;
}

if (typeof window !== "undefined") void loadPlayerModule().catch(() => {});

export const afterRegistration = <T>(read: T | Promise<T>) =>
  customElements.get("hyperframes-player") ? read : loadPlayerModule().then(() => read);
