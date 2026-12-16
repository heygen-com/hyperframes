import { vi } from "vitest";

/** Loads the pool module once, so its cold load (seconds on a busy runner) lands in setup, not a test. */
export async function preloadParallelCoordinator(): Promise<void> {
  vi.doMock("../frameCapture.js", () => ({}));
  await import("../parallelCoordinator.js");
  vi.doUnmock("../frameCapture.js");
  vi.resetModules();
}
