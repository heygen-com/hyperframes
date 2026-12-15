// @vitest-environment happy-dom

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = { attempts: 0, failing: true, pending: false };

function playerChunk() {
  state.attempts += 1;
  if (state.pending) return new Promise(() => {});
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
  // Compiles Player's module graph once, so a test's fresh import only re-runs it within the test's time.
  beforeAll(async () => {
    vi.doMock("@hyperframes/player", playerChunk);
    await import("./Player");
  }, 60_000);

  beforeEach(() => {
    vi.resetModules();
    vi.doMock("@hyperframes/player", playerChunk);
    Object.assign(state, { attempts: 0, failing: true, pending: false });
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

  async function renderFresh(props: Record<string, unknown>) {
    const fresh = { react: await import("react"), dom: await import("react-dom/client") };
    const { Player } = await import("./Player");
    const onPreviewError = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = fresh.dom.createRoot(host);
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    await fresh.react.act(async () => {
      root.render(fresh.react.createElement(Player, { onLoad: vi.fn(), onPreviewError, ...props }));
    });
    const failed = () => host.querySelector('[data-testid="composition-preview-error"]') !== null;
    const mounted = () => host.querySelector("hyperframes-player") !== null;
    const unmount = () => {
      fresh.react.act(() => root.unmount());
      host.remove();
    };
    return { act: fresh.react.act, onPreviewError, failed, mounted, unmount };
  }

  // fails without the fix: a player module that failed to load left the first load waiting with no Retry.
  it("fails a mount with Retry preview when the player module cannot load", async () => {
    const view = await renderFresh({ directUrl: "/api/projects/demo/preview" });
    await view.act(() => vi.waitFor(() => expect(view.onPreviewError).toHaveBeenCalledTimes(1)));
    expect(view.mounted()).toBe(false);
    expect(view.failed()).toBe(true);
    view.unmount();
  });

  describe("a player module that never loads", () => {
    beforeEach(() => {
      state.pending = true;
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    // fails without the fix: the pending import held a failed token and ticket lookup open, so Retry never came.
    it("fails a sealed preview at the lookup deadline when its token and ticket never come", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("", { status: 503 })),
      );
      const { loadLimitMs } = await import("@hyperframes/player/load-limit");
      const LOOKUP_DEADLINE_MS = loadLimitMs();
      const view = await renderFresh({ projectId: "demo", sandboxOrigin: "opaque" });
      await view.act(() => vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS));
      expect(view.failed()).toBe(true);
      expect(view.mounted()).toBe(false);
      view.unmount();
    });

    // fails without the fix: nothing bounded the import, so the first load waited forever with no Retry.
    it("fails the preview with Retry once the module's deadline passes", async () => {
      const { loadLimitMs } = await import("@hyperframes/player/load-limit");
      const REGISTRATION_DEADLINE_MS = loadLimitMs();
      const view = await renderFresh({ directUrl: "/api/projects/demo/preview" });
      await view.act(() => vi.advanceTimersByTimeAsync(REGISTRATION_DEADLINE_MS - 1));
      expect(view.failed()).toBe(false);
      await view.act(() => vi.advanceTimersByTimeAsync(1));
      expect(view.failed()).toBe(true);
      expect(view.onPreviewError).toHaveBeenCalledTimes(1);
      view.unmount();
    });
  });
});
