// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest";

const state = { attempts: 0, failing: true };

function playerChunk() {
  state.attempts += 1;
  if (state.failing) throw new Error("chunk load failed");
  return {};
}

// A fresh Player module per test: its module-scope kick consumes the first, failing attempt.
async function freshPlayer() {
  const { loadPlayerModule } = await import("./Player");
  await loadPlayerModule().catch(() => {});
  return loadPlayerModule;
}

describe("loadPlayerModule", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doMock("@hyperframes/player", playerChunk);
    Object.assign(state, { attempts: 0, failing: true });
  });

  it("kicks the import at module scope, before any mount", async () => {
    await import("./Player");
    await vi.waitFor(() => expect(state.attempts).toBe(1));
  });

  it("does not hand a later mount the promise a failed load already rejected", async () => {
    const loadPlayerModule = await freshPlayer();
    // vitest rewraps a throwing mock factory, so assert the rejection, not its text.
    await expect(loadPlayerModule()).rejects.toThrow();
    const failedAttempts = state.attempts;

    state.failing = false;

    await expect(loadPlayerModule()).resolves.toBeDefined();
    expect(state.attempts).toBeGreaterThan(failedAttempts);
  });

  it("hands every mount the same resolved promise", async () => {
    const loadPlayerModule = await freshPlayer();
    state.failing = false;
    const first = loadPlayerModule();
    await first;

    expect(loadPlayerModule()).toBe(first);
    expect(loadPlayerModule()).toBe(first);
  });
});
