export const LAUNCH_TIMEOUT_MS = 20_000;
export const LAUNCH_ATTEMPTS = 2;

/** A browser test's beforeAll must outlast every launch attempt, or a stuck first launch never gets its retry. */
export const BROWSER_HOOK_TIMEOUT_MS = LAUNCH_TIMEOUT_MS * LAUNCH_ATTEMPTS + 10_000;
