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

// The shortest load limit the player gives a page.
export const REGISTRATION_DEADLINE_MS = 30_000;

export function afterRegistration(run: () => void, fail: (err: unknown) => void): void {
  if (customElements.get("hyperframes-player")) return run();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    const message = `The player module did not load within ${REGISTRATION_DEADLINE_MS / 1000}s`;
    timer = setTimeout(() => reject(new Error(message)), REGISTRATION_DEADLINE_MS);
  });
  void Promise.race([loadPlayerModule(), expired])
    .finally(() => clearTimeout(timer))
    .then(run, fail);
}
