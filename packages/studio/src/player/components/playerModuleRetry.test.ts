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
  const { loadPlayerModule } = await import("./playerModule");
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

  // fails without the fix: a player module that failed to load left the first load waiting with no Retry.
  it("fails a mount with Retry preview when the player module cannot load", async () => {
    const fresh = { react: await import("react"), dom: await import("react-dom/client") };
    const { Player } = await import("./Player");
    const onPreviewError = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = fresh.dom.createRoot(host);
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    await fresh.react.act(async () => {
      root.render(
        fresh.react.createElement(Player, {
          directUrl: "/api/projects/demo/preview",
          onLoad: vi.fn(),
          onPreviewError,
        }),
      );
    });
    await fresh.react.act(() => vi.waitFor(() => expect(onPreviewError).toHaveBeenCalledTimes(1)));
    expect(host.querySelector("hyperframes-player")).toBeNull();
    expect(host.querySelector('[data-testid="composition-preview-error"]')).not.toBeNull();
    fresh.react.act(() => root.unmount());
    host.remove();
  });
});
