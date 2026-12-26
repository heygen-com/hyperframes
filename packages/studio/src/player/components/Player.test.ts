// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Player, readPreviewErrorMessage, shouldShowCompositionLoadingOverlay } from "./Player";
import { hasUnloadedAssets } from "./previewAssetWait";
import { expectPreviewDocument, previewEditingClient } from "../lib/previewChannel";
import { primeFrameToken } from "../lib/frameToken";
import { loadLimitMs } from "@hyperframes/player/load-limit";
import { STUDIO_PREVIEW_PAGE_DEADLINE_MS } from "@hyperframes/core/studio-preview-mark";
const LOOKUP_DEADLINE_MS = loadLimitMs();
import { usePlayerStore } from "../store/playerStore";
import { READY_TIMEOUT_CAUSE } from "../hooks/useShadowReloadRetry";
import { onPreviewDocumentLoaded } from "../sceneSwap";

vi.mock("@hyperframes/player", () => ({}));
vi.mock("../lib/previewChannel", async (original) => {
  const channel = await original<typeof import("../lib/previewChannel")>();
  return { ...channel, expectPreviewDocument: vi.fn(channel.expectPreviewDocument) };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let lifecycleLog: string[] = [];
const playersMade: HTMLElement[] = [];
let onPlayerConnect: ((player: TestHyperframesPlayer) => void) | null = null;

class TestHyperframesPlayer extends HTMLElement {
  readonly iframeElement = document.createElement("iframe");

  constructor() {
    super();
    playersMade.push(this);
    this.attachShadow({ mode: "open" });

    const addIframeListener = this.iframeElement.addEventListener.bind(this.iframeElement);
    this.iframeElement.addEventListener = ((type, listener, options) => {
      lifecycleLog.push(`iframe:${type}`);
      addIframeListener(type, listener, options);
    }) as typeof this.iframeElement.addEventListener;

    const addPlayerListener = this.addEventListener.bind(this);
    this.addEventListener = ((type, listener, options) => {
      lifecycleLog.push(`player:${type}`);
      addPlayerListener(type, listener, options);
    }) as typeof this.addEventListener;

    const setPlayerAttribute = this.setAttribute.bind(this);
    this.setAttribute = (name, value) => {
      if (name === "src") lifecycleLog.push("src");
      setPlayerAttribute(name, value);
    };
  }

  connectedCallback() {
    onPlayerConnect?.(this);
  }
}

if (!customElements.get("hyperframes-player")) {
  customElements.define("hyperframes-player", TestHyperframesPlayer);
}

afterEach(() => {
  onPlayerConnect = null;
  if (root) act(() => root?.unmount());
  root = null;
  lifecycleLog = [];
  document.body.innerHTML = "";
});

type PlayerProps = Parameters<typeof Player>[0];

async function renderPlayer(props: Partial<PlayerProps> = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const render = () =>
    act(async () => {
      root?.render(
        createElement(Player, {
          directUrl: "/api/projects/demo/preview",
          onLoad: vi.fn(),
          suppressLoadingOverlay: true,
          ...props,
        }),
      );
      await Promise.resolve();
    });
  await render();
  const rerender = (next: Partial<PlayerProps>) => {
    Object.assign(props, next);
    return render();
  };
  return { host, rerender };
}

async function mountPlayer(props: Partial<PlayerProps> = {}) {
  const { host, rerender } = await renderPlayer(props);
  const player = host.querySelector<TestHyperframesPlayer>("hyperframes-player");
  if (!player) throw new Error("player did not mount");
  return { host, player, rerender };
}

const twoFrames = () => act(async () => void (await new Promise((r) => setTimeout(r, 80))));

const flushEffects = () => act(async () => await Promise.resolve());

function createAudioIframe() {
  const iframe = document.createElement("iframe");
  document.body.appendChild(iframe);
  const audio = iframe.contentDocument?.createElement("audio");
  expect(audio).toBeDefined();
  iframe.contentDocument?.body.appendChild(audio!);
  return { audio: audio!, iframe };
}

describe("preview errors", () => {
  it("reads the player probe error for the visible retry state", () => {
    expect(
      readPreviewErrorMessage(
        new CustomEvent("error", {
          detail: { message: "Composition timeline not found after 8s" },
        }),
      ),
    ).toBe("Composition timeline not found after 8s");
  });

  it("falls back when the player emits an unstructured error", () => {
    expect(readPreviewErrorMessage(new Event("error"))).toBe(
      "The composition preview did not become ready.",
    );
  });

  it("unmounts cleanly when the player element is already detached", async () => {
    const { player } = await mountPlayer();

    // A container re-render, a crossfade swap, or a page-translation extension
    // can detach the element before React tears the Player down. Cleanup must
    // not throw NotFoundError — the error boundary turns that into a
    // full-screen "Something went wrong".
    player.remove();

    expect(() => act(() => root?.unmount())).not.toThrow();
    root = null;
  });

  // fails without the fix: a frame whose agent never answered kept its client, and its window listener held the
  // retired frame, until a load that never comes.
  it("disposes the frame's editing-port client when it unmounts", async () => {
    const ref = vi.fn();
    await mountPlayer({ ref } as Partial<PlayerProps>);
    const client = previewEditingClient(ref.mock.calls[0]?.[0] as HTMLIFrameElement);

    act(() => root?.unmount());
    root = null;

    const outcome = await Promise.race([
      client.request("assets-unloaded", {}).then(
        () => "answered",
        (error: { code?: string }) => error.code,
      ),
      new Promise((resolve) => setTimeout(() => resolve("pending"), 50)),
    ]);
    expect(outcome).toBe("disposed");
  });

  it("leaves a callback ref alone on unmount, so a frame its owner made live since is kept", async () => {
    // A shadow reload's promotion makes its frame the live one without calling the live Player's ref.
    const ref = vi.fn();
    const { player } = await mountPlayer({ ref } as Partial<PlayerProps>);
    const frame = ref.mock.calls[0]?.[0] as HTMLIFrameElement;
    player.shadowRoot!.append(frame); // where <hyperframes-player> keeps its frame
    expect(frame.isConnected).toBe(true);

    act(() => root?.unmount());
    root = null;

    expect(ref).toHaveBeenCalledTimes(1);
    expect(frame.isConnected).toBe(false);
  });

  it("puts the preview on the player's once-a-second paused heartbeat", async () => {
    const { player } = await mountPlayer();
    expect(player.hasAttribute("low-power-idle")).toBe(true);
  });

  it("attaches lifecycle listeners before navigating the player", async () => {
    await mountPlayer();
    const srcIndex = lifecycleLog.indexOf("src");

    expect(srcIndex).toBeGreaterThan(-1);
    for (const listener of [
      "iframe:load",
      "player:click",
      "player:shadertransitionstate",
      "player:ready",
      "player:painted",
      "player:error",
    ]) {
      expect(lifecycleLog.indexOf(listener)).toBeGreaterThan(-1);
      expect(lifecycleLog.indexOf(listener)).toBeLessThan(srcIndex);
    }
  });

  it("retries a failed preview with a fresh player URL", async () => {
    const onPainted = vi.fn();
    const { host, player } = await mountPlayer({ onPainted, isPlayTarget: true });

    act(() => void player.dispatchEvent(new Event("painted")));

    act(() => {
      player.dispatchEvent(
        new CustomEvent("error", {
          detail: { message: "Composition timeline not found after 8s" },
        }),
      );
    });

    expect(host.querySelector('[data-testid="composition-preview-error"]')).not.toBeNull();
    const retry = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent === "Retry preview",
    );
    if (!retry) throw new Error("retry action did not render");

    usePlayerStore.setState({ timelineReady: true, isPlaying: true, playWhenReady: true });
    act(() => retry.click());
    expect(usePlayerStore.getState(), "what the failed page played").toMatchObject({
      isPlaying: false,
      playWhenReady: false,
      timelineReady: true, // the clips stay on screen
      errorCards: 0, // so a press from here on waits for the new page
    });

    const retried = [...host.querySelectorAll<TestHyperframesPlayer>("hyperframes-player")].at(-1)!;
    expect(retried).not.toBe(player);
    expect(player.isConnected).toBe(true);
    act(() => void retried.dispatchEvent(new Event("ready")));
    expect(player.isConnected).toBe(true);
    act(() => void retried.dispatchEvent(new Event("painted")));
    expect(player.isConnected).toBe(false);
    const retryUrl = new URL(retried.getAttribute("src") ?? "", window.location.origin);
    expect(retryUrl.searchParams.get("_hfStudioRetry")).toBe("1");
    expect(host.querySelector('[data-testid="composition-preview-error"]')).toBeNull();
    expect(onPainted.mock.calls.map(([details]) => details.loadId)).toEqual([1, 2]);
  });

  /** The card is up, and a Play pressed on it is dropped; `kept` says whether one pressed now waits. */
  const failingFilm = async () => {
    const store = usePlayerStore.getState;
    const mounted = await mountPlayer({
      isPlayTarget: true,
      onPreviewError: () => store().setPreviewFailed(true),
    });
    const kept = () => {
      store().setPlayWhenReady(true);
      const { playWhenReady } = store();
      store().setPlayWhenReady(false);
      return playWhenReady;
    };
    act(() => {
      mounted.player.dispatchEvent(
        new CustomEvent("error", { detail: { message: "Took too long" } }),
      );
    });
    expect(mounted.host.querySelector('[data-testid="composition-preview-error"]')).not.toBeNull();
    expect(kept(), "on the card").toBe(false);
    return { ...mounted, kept };
  };

  it("keeps a Play pressed once a failed preview gets ready late, before it is shown", async () => {
    const { player, kept } = await failingFilm();
    const other = await mountPlayer();
    act(() => void other.player.dispatchEvent(new Event("ready")));
    expect(kept(), "another page got ready, the card still shows").toBe(false);
    act(() => void player.dispatchEvent(new Event("ready")));
    expect(usePlayerStore.getState().previewFailed, "not shown yet").toBe(true);
    expect(kept()).toBe(true);
  });

  it("leaves a waiting Play alone when a film behind the played one fails", async () => {
    const store = usePlayerStore.getState;
    const { host, player } = await mountPlayer();
    store().setPlayWhenReady(true);
    act(() => {
      player.dispatchEvent(new CustomEvent("error", { detail: { message: "Took too long" } }));
    });
    expect(host.querySelector('[data-testid="composition-preview-error"]')).not.toBeNull();
    expect(store().playWhenReady).toBe(true);
    store().setPlayWhenReady(false);
  });

  // Another composition, the panel put back, a still in its place: each takes the failed player off the page.
  it("keeps a Play pressed after the failed player left the page", async () => {
    const { rerender, kept } = await failingFilm();
    await rerender({ key: "next" } as Partial<PlayerProps>);
    expect(kept()).toBe(true);
  });

  // fails without the fix: Chromium fires a synchronous about:blank load when the
  // player's iframe connects before src is assigned, throwing ReferenceError on
  // `unmount` inside remount() and prematurely promoting a blank frame.
  it("ignores the pre-navigation blank-document load during retry insertion", async () => {
    const onLoad = vi.fn();
    const { host, player } = await mountPlayer({ onLoad });

    act(() => {
      player.dispatchEvent(
        new CustomEvent("error", {
          detail: { message: "Composition timeline not found after 8s" },
        }),
      );
    });

    const retry = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent === "Retry preview",
    );
    if (!retry) throw new Error("retry action did not render");

    onPlayerConnect = (next) => {
      next.iframeElement.dispatchEvent(new Event("load"));
      next.iframeElement.setAttribute("src", next.getAttribute("src") ?? "");
    };

    const errors: unknown[] = [];
    const onError = (event: ErrorEvent) => errors.push(event.error ?? event.message);
    window.addEventListener("error", onError);
    try {
      expect(() => act(() => retry.click())).not.toThrow();
    } finally {
      window.removeEventListener("error", onError);
    }
    expect(errors).toEqual([]);

    const retried = [...host.querySelectorAll<TestHyperframesPlayer>("hyperframes-player")].at(-1)!;
    expect(retried).not.toBe(player);
    expect(player.isConnected).toBe(true);
    expect(retried.style.visibility).toBe("hidden");
    expect(onLoad).not.toHaveBeenCalled();

    // A load alone proves nothing: a sandboxed frame loads an error page too.
    act(() => void retried.iframeElement.dispatchEvent(new Event("load")));
    expect(player.isConnected).toBe(true);
    expect(retried.style.visibility).toBe("hidden");
    act(() => void retried.dispatchEvent(new Event("painted")));
    expect(player.isConnected).toBe(false);
    expect(retried.style.visibility).toBe("");
    expect(onLoad).toHaveBeenCalledTimes(1);

    act(() => root?.unmount());
    root = null;
    expect(host.querySelectorAll("hyperframes-player")).toHaveLength(0);
  });

  // fails without the fix: a synchronous load during remount() hit TDZ on `unmount`
  // and then wrote the already-promoted unmount back into `replacement`.
  it("promotes cleanly when a retried player comes ready synchronously on connect", async () => {
    const { host, player } = await mountPlayer();

    act(() => {
      player.dispatchEvent(new CustomEvent("error", { detail: { message: "boom" } }));
    });
    const retryButton = () =>
      Array.from(host.querySelectorAll("button")).find(
        (button) => button.textContent === "Retry preview",
      );

    onPlayerConnect = (next) => {
      next.iframeElement.setAttribute("src", next.getAttribute("src") ?? "");
      next.iframeElement.dispatchEvent(new Event("load"));
      next.dispatchEvent(new Event("ready"));
      next.dispatchEvent(new Event("painted"));
    };

    const errors: unknown[] = [];
    const onError = (event: ErrorEvent) => errors.push(event.error ?? event.message);
    window.addEventListener("error", onError);
    try {
      expect(() => act(() => retryButton()!.click())).not.toThrow();
    } finally {
      window.removeEventListener("error", onError);
    }
    expect(errors).toEqual([]);

    const retried = [...host.querySelectorAll<TestHyperframesPlayer>("hyperframes-player")].at(-1)!;
    expect(retried).not.toBe(player);
    expect(player.isConnected).toBe(false);
    expect(retried.isConnected).toBe(true);
    expect(retried.style.visibility).toBe("");

    // A second retry must keep the promoted player shown until the third player loads.
    onPlayerConnect = null;
    act(() => {
      retried.dispatchEvent(new CustomEvent("error", { detail: { message: "boom again" } }));
    });
    act(() => retryButton()!.click());
    const third = [...host.querySelectorAll<TestHyperframesPlayer>("hyperframes-player")].at(-1)!;
    expect(third).not.toBe(retried);
    expect(retried.isConnected).toBe(true);

    act(() => void third.dispatchEvent(new Event("painted")));
    expect(retried.isConnected).toBe(false);
    expect(third.isConnected).toBe(true);

    act(() => root?.unmount());
    root = null;
    expect(host.querySelectorAll("hyperframes-player")).toHaveLength(0);
  });

  it("runs a Retry's load once, when its runtime comes ready before its frame loads", async () => {
    const onLoad = vi.fn();
    const { host, player } = await mountPlayer({ onLoad });
    act(() => void player.iframeElement.dispatchEvent(new Event("load")));
    act(() => void player.dispatchEvent(new CustomEvent("error", { detail: { message: "x" } })));
    act(() =>
      [...host.querySelectorAll("button")].find((b) => b.textContent === "Retry preview")!.click(),
    );
    const retried = [...host.querySelectorAll<TestHyperframesPlayer>("hyperframes-player")].at(-1)!;
    act(() => void retried.dispatchEvent(new Event("painted")));
    expect(player.isConnected).toBe(false);
    expect(onLoad).toHaveBeenCalledTimes(1);
    act(() => void retried.iframeElement.dispatchEvent(new Event("load")));
    expect(onLoad).toHaveBeenCalledTimes(2);
  });

  it("ignores the pre-navigation blank-document load on initial mount", async () => {
    const onLoad = vi.fn();
    onPlayerConnect = (next) => {
      next.iframeElement.dispatchEvent(new Event("load"));
      next.iframeElement.setAttribute("src", next.getAttribute("src") ?? "");
    };

    const { player } = await mountPlayer({ onLoad });
    expect(onLoad).not.toHaveBeenCalled();

    act(() => void player.iframeElement.dispatchEvent(new Event("load")));
    expect(onLoad).toHaveBeenCalledTimes(1);
  });
});

describe("a first load whose page the server is still building", () => {
  const shownError = (host: HTMLElement) =>
    host.querySelector('[data-testid="composition-preview-error"]') !== null;
  const timedOut = new CustomEvent("error", {
    detail: { message: "Composition timeline not found after 90s" },
  });

  /** The player's frame, connected under its addressed player, still on its first blank document. */
  async function blankFramePlayer() {
    vi.useFakeTimers();
    onPlayerConnect = (next) => {
      const frame = next.iframeElement;
      next.shadowRoot!.append(frame);
      Object.defineProperty(frame, "contentDocument", {
        value: { URL: "about:blank", readyState: "complete" },
        configurable: true,
      });
    };
    const mounted = await mountPlayer();
    const arrive = () =>
      Object.defineProperty(mounted.player.iframeElement, "contentDocument", {
        value: { URL: "http://localhost/api/projects/demo/preview", readyState: "complete" },
        configurable: true,
      });
    return { ...mounted, arrive };
  }
  const wait = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));
  afterEach(() => void vi.useRealTimers());

  // fails without the fix: the player's own limit passed while the page was still being built, and Studio showed
  // "Composition timeline not found" for a film that came up once its page arrived.
  it("keeps waiting past the player's limit, and comes up once its page arrives", async () => {
    const { host, player, arrive } = await blankFramePlayer();

    act(() => void player.dispatchEvent(timedOut));
    await wait(30_000);
    expect(shownError(host)).toBe(false);

    arrive();
    await wait(1_000);
    act(() => void player.dispatchEvent(new Event("ready")));
    await wait(LOOKUP_DEADLINE_MS);
    expect(shownError(host)).toBe(false);
  });

  it("fails once its page arrived and its timeline still did not come within the player's limit", async () => {
    const { host, player, arrive } = await blankFramePlayer();
    act(() => void player.dispatchEvent(timedOut));
    arrive();
    await wait(1_000);
    expect(shownError(host)).toBe(false);

    await wait(LOOKUP_DEADLINE_MS);
    expect(shownError(host)).toBe(true);
  });

  it("fails once the server's own page deadline and the player's limit pass with the page never sent", async () => {
    const { host, player } = await blankFramePlayer();
    act(() => void player.dispatchEvent(timedOut));
    await wait(STUDIO_PREVIEW_PAGE_DEADLINE_MS);
    expect(shownError(host)).toBe(false);

    await wait(2 * LOOKUP_DEADLINE_MS);
    expect(shownError(host)).toBe(true);
  });

  it("fails at the player's limit when the page has already arrived", async () => {
    const { host, player, arrive } = await blankFramePlayer();
    arrive();
    act(() => void player.dispatchEvent(timedOut));
    expect(shownError(host)).toBe(true);
  });
});

describe("a host's sandbox origin", () => {
  const token = "T".repeat(43);
  /** Tickets in the form the server mints them: 43 base64url characters. */
  const minted = (start: string) => start.padEnd(43, "_");
  const TICKET = { ticket: minted("t"), secret: minted("s") };
  const answered = (body: unknown) => ({ ok: body !== null, json: async () => body }) as Response;
  /** Token lookups answered by `lookup`; a ticket lookup gets none, unless the test gives one. */
  const stubLookups = (lookup: () => Promise<Response>, ticket: () => unknown = () => TICKET) => {
    const tokens = vi.fn(lookup);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === "/api/projects/demo/preview-ticket") return answered(ticket());
      expect(String(input)).toBe("/api/projects/demo/frame-token");
      return tokens();
    });
    return tokens;
  };
  const stubFrameToken = (body: { token?: string } | null, ticket?: () => unknown) =>
    stubLookups(async () => answered(body), ticket);
  const settle = () =>
    act(async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
  const shown = () =>
    [...document.querySelectorAll<TestHyperframesPlayer>("hyperframes-player")].at(-1)!;
  afterEach(() => {
    primeFrameToken(null);
    vi.restoreAllMocks();
  });

  // fails without the fix: the sealed frame got its address only after the page's own ticket read answered.
  it("sets a primed sealed preview's address in the turn it mounts, with no token or ticket read first", async () => {
    let answer!: (response: Response) => void;
    const lookups = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() => new Promise<Response>((resolve) => (answer = resolve)));
    primeFrameToken({ projectId: "demo", token, ticket: TICKET });
    await renderPlayer({ directUrl: undefined, projectId: "demo", sandboxOrigin: "opaque" });
    await settle();
    expect(shown().getAttribute("src")).toBe(
      `/api/projects/demo/preview/~${token}?hf-doc=${TICKET.ticket}`,
    );
    expect(lookups.mock.calls.map(([url]) => String(url))).toEqual([
      "/api/projects/demo/frame-token",
    ]);
    answer({ ok: true, json: async () => ({ token }) } as Response);
  });

  // fails without the fix: a read that rejected left the attempt open, with no player, failure or Retry.
  it("fails with Retry preview when reading the preview's path throws", async () => {
    stubFrameToken({ token });
    primeFrameToken({ projectId: "..", token: "S".repeat(43) });
    const { host } = await renderPlayer({
      directUrl: undefined,
      projectId: "demo",
      sandboxOrigin: "opaque",
    });
    await settle();
    expect(host.querySelector("hyperframes-player")).toBeNull();
    expect(host.querySelector('[data-testid="composition-preview-error"]')).not.toBeNull();
  });

  // fails without the fix: a stale primed token left the player on a path the server refuses.
  it("loads a sealed preview again under the current token when the primed one is stale", async () => {
    stubFrameToken({ token });
    primeFrameToken({ projectId: "demo", token: "S".repeat(43) });
    const { player } = await mountPlayer({
      directUrl: undefined,
      projectId: "demo",
      sandboxOrigin: "opaque",
    });
    await settle();
    expect(shown().getAttribute("src")).toBe(
      `/api/projects/demo/preview/~${token}?hf-doc=${TICKET.ticket}`,
    );

    // The shown frame, under the stale token, is refused; its Retry keeps the current token, never the stale one.
    act(() => {
      player.dispatchEvent(new CustomEvent("error", { detail: { message: "refused" } }));
    });
    const retry = Array.from(document.querySelectorAll("button")).find(
      (button) => button.textContent === "Retry preview",
    );
    if (!retry) throw new Error("retry action did not render");
    act(() => retry.click());
    await settle();
    expect(shown()).not.toBe(player);
    expect(shown().getAttribute("src")).toBe(
      `/api/projects/demo/preview/~${token}?_hfStudioRetry=1&hf-doc=${TICKET.ticket}`,
    );
  });

  it("loads a primed token found stale after the preview showed in a new frame", async () => {
    let answer!: (response: Response) => void;
    stubLookups(() => new Promise<Response>((resolve) => (answer = resolve)));
    primeFrameToken({ projectId: "demo", token: "S".repeat(43) });
    const { player } = await mountPlayer({
      directUrl: undefined,
      projectId: "demo",
      sandboxOrigin: "opaque",
    });
    await settle();
    expect(player.getAttribute("src")).toBe(
      `/api/projects/demo/preview/~${"S".repeat(43)}?hf-doc=${TICKET.ticket}`,
    );
    answer({ ok: true, json: async () => ({ token }) } as Response);
    await settle();
    expect(shown()).not.toBe(player);
    act(() => void shown().dispatchEvent(new Event("painted")));
    expect(player.isConnected).toBe(false);
    expect(shown().getAttribute("src")).toBe(
      `/api/projects/demo/preview/~${token}?hf-doc=${TICKET.ticket}`,
    );
  });

  // fails without the fix: when the background check failed, Retry preview kept loading the unconfirmed primed token.
  it("asks for the current token again on Retry preview when the primed one was never confirmed", async () => {
    const answers: ({ token: string } | null)[] = [null, { token }];
    const fetch = stubLookups(async () => answered(answers.shift() ?? null));
    primeFrameToken({ projectId: "demo", token: "S".repeat(43) });
    const { player } = await mountPlayer({
      directUrl: undefined,
      projectId: "demo",
      sandboxOrigin: "opaque",
    });
    await settle();
    expect(player.getAttribute("src")).toBe(
      `/api/projects/demo/preview/~${"S".repeat(43)}?hf-doc=${TICKET.ticket}`,
    );

    act(() => {
      player.dispatchEvent(new CustomEvent("error", { detail: { message: "refused" } }));
    });
    const retry = Array.from(document.querySelectorAll("button")).find(
      (button) => button.textContent === "Retry preview",
    );
    if (!retry) throw new Error("retry action did not render");
    act(() => retry.click());
    await settle();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(shown()).not.toBe(player);
    expect(shown().getAttribute("src")).toBe(
      `/api/projects/demo/preview/~${token}?_hfStudioRetry=1&hf-doc=${TICKET.ticket}`,
    );
  });

  /** Token lookups answered in the order the test releases them. */
  const heldLookups = () => {
    const held: ((token: string) => void)[] = [];
    stubLookups(
      () =>
        new Promise<Response>((resolve) =>
          held.push((answer) => resolve(answered({ token: answer }))),
        ),
    );
    return held;
  };
  const retryAfterError = () => {
    act(() => {
      player().dispatchEvent(new CustomEvent("error", { detail: { message: "refused" } }));
    });
    const retry = Array.from(document.querySelectorAll("button")).find(
      (button) => button.textContent === "Retry preview",
    );
    if (!retry) throw new Error("retry action did not render");
    act(() => retry.click());
  };
  const player = () => [...document.querySelectorAll("hyperframes-player")].at(-1) as HTMLElement;

  // fails without the fix: the first load's late token check replaced the retry's URL with an older token.
  it("keeps Retry preview's load when the first load's token check answers late", async () => {
    const held = heldLookups();
    primeFrameToken({ projectId: "demo", token: "S".repeat(43) });
    await mountPlayer({ directUrl: undefined, projectId: "demo", sandboxOrigin: "opaque" });
    await settle();
    retryAfterError();
    held[1]?.(token);
    await settle();
    held[0]?.("O".repeat(43));
    await settle();
    expect(player().getAttribute("src")).toBe(
      `/api/projects/demo/preview/~${token}?_hfStudioRetry=1&hf-doc=${TICKET.ticket}`,
    );
  });

  // fails without the fix: a retry whose token lookup never answered stayed on the failed address with no Retry, and
  // then dropped the token that was working.
  it("starts a bounded load under the working token when Retry preview's token lookup never answers", async () => {
    const held = heldLookups();
    primeFrameToken({ projectId: "demo", token });
    await mountPlayer({ directUrl: undefined, projectId: "demo", sandboxOrigin: "opaque" });
    await settle();
    held[0]?.(token);
    await settle();
    vi.useFakeTimers();
    try {
      retryAfterError();
      await vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS);
      expect(player().getAttribute("src")).toBe(
        `/api/projects/demo/preview/~${token}?_hfStudioRetry=1&hf-doc=${TICKET.ticket}`,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: a retry took a token primed for the project while its preview was open, and kept it.
  it("asks for the current token on Retry preview even when the host primed another one meanwhile", async () => {
    stubFrameToken({ token });
    primeFrameToken({ projectId: "demo", token });
    await mountPlayer({ directUrl: undefined, projectId: "demo", sandboxOrigin: "opaque" });
    await settle();
    primeFrameToken({ projectId: "demo", token: "S".repeat(43) });
    retryAfterError();
    await settle();
    expect(player().getAttribute("src")).toBe(
      `/api/projects/demo/preview/~${token}?_hfStudioRetry=1&hf-doc=${TICKET.ticket}`,
    );
  });

  // fails without the fix: a second retry whose lookup failed went back to the first load's token, not the last one.
  it("keeps the token the last Retry preview loaded when a later retry's lookup fails", async () => {
    const answers: ({ token: string } | null)[] = [{ token }, { token: "N".repeat(43) }, null];
    stubLookups(async () => answered(answers.shift() ?? null));
    primeFrameToken({ projectId: "demo", token });
    await mountPlayer({ directUrl: undefined, projectId: "demo", sandboxOrigin: "opaque" });
    await settle();
    retryAfterError();
    await settle();
    vi.useFakeTimers();
    try {
      retryAfterError();
      await vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS);
      expect(player().getAttribute("src")).toBe(
        `/api/projects/demo/preview/~${"N".repeat(43)}?_hfStudioRetry=2&hf-doc=${TICKET.ticket}`,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: an earlier retry answering last loaded over the later one.
  it("keeps the latest Retry preview's load when an earlier retry answers last", async () => {
    const held = heldLookups();
    primeFrameToken({ projectId: "demo", token });
    await mountPlayer({ directUrl: undefined, projectId: "demo", sandboxOrigin: "opaque" });
    await settle();
    retryAfterError();
    retryAfterError();
    held[2]?.(token);
    await settle();
    held[1]?.("O".repeat(43));
    held[0]?.(token);
    await settle();
    expect(player().getAttribute("src")).toBe(
      `/api/projects/demo/preview/~${token}?_hfStudioRetry=2&hf-doc=${TICKET.ticket}`,
    );
  });

  it.each([
    ["/api/projects/demo/preview", `/api/projects/demo/preview/~${token}?hf-doc=${TICKET.ticket}`],
    [
      "/api/projects/demo/preview/comp/scene.html",
      `/api/projects/demo/preview/~${token}/comp/scene.html?hf-doc=${TICKET.ticket}`,
    ],
    [
      "/api/projects/demo/preview?_t=1",
      `/api/projects/demo/preview/~${token}?_t=1&hf-doc=${TICKET.ticket}`,
    ],
    // A reload starts from the frame's own src, which already carries a token, maybe a stale one.
    [
      `/api/projects/demo/preview/~${token}?_t=2`,
      `/api/projects/demo/preview/~${token}?_t=2&hf-doc=${TICKET.ticket}`,
    ],
    [
      `/api/projects/demo/preview/~${"S".repeat(43)}/comp/scene.html`,
      `/api/projects/demo/preview/~${token}/comp/scene.html?hf-doc=${TICKET.ticket}`,
    ],
  ])(
    "seals an opaque preview of %s and loads it under its project's frame token",
    async (directUrl, sealed) => {
      stubFrameToken({ token });
      const { player } = await mountPlayer({ directUrl, sandboxOrigin: "opaque" });
      await settle();
      expect(player.hasAttribute("sandbox-origin")).toBe(true);
      expect(shown().getAttribute("src")).toBe(sealed);
    },
  );

  // fails without the fix: no write named its page, so any page in the frame could answer for it.
  it("loads each sealed write under a ticket of its own, and takes only that page's port", async () => {
    let mints = 0;
    stubFrameToken({ token }, () => ({
      ticket: minted(`t${++mints}`),
      secret: minted(`s${mints}`),
    }));
    await mountPlayer({ directUrl: undefined, projectId: "demo", sandboxOrigin: "opaque" });
    await settle();
    expect(shown().getAttribute("src")).toBe(
      `/api/projects/demo/preview/~${token}?hf-doc=${minted("t1")}`,
    );
    expect(expectPreviewDocument).toHaveBeenLastCalledWith(shown().iframeElement, minted("s1"));
    retryAfterError();
    await settle();
    expect(shown().getAttribute("src")).toBe(
      `/api/projects/demo/preview/~${token}?_hfStudioRetry=1&hf-doc=${minted("t2")}`,
    );
    expect(expectPreviewDocument).toHaveBeenLastCalledWith(shown().iframeElement, minted("s2"));
  });

  // fails without the fix: a reload starts from the frame's own absolute src, which got no ticket, so nothing edited.
  it("loads a reload of the frame's own URL under a new ticket, in place of the spent one", async () => {
    stubFrameToken({ token }, () => ({ ticket: minted("t2"), secret: minted("s2") }));
    const own = `/api/projects/demo/preview/~${token}?hf-doc=${minted("t1")}&_t=5`;
    const directUrl = new URL(own, window.location.origin).href;
    await mountPlayer({ directUrl, sandboxOrigin: "opaque" });
    await settle();
    expect(shown().getAttribute("src")).toBe(
      `/api/projects/demo/preview/~${token}?hf-doc=${minted("t2")}&_t=5`,
    );
    expect(expectPreviewDocument).toHaveBeenLastCalledWith(shown().iframeElement, minted("s2"));
  });

  /** A sealed film whose token lookups the test answers; past the deadline unless the test answers in time. */
  const sealedFilm = async (
    answers: () => { token: string } | null,
    tickets: () => unknown = () => TICKET,
    props: Partial<PlayerProps> = {},
  ) => {
    vi.useFakeTimers();
    const lookups = stubLookups(async () => answered(answers()), tickets);
    const { host } = await renderPlayer({
      directUrl: undefined,
      projectId: "demo",
      sandboxOrigin: "opaque",
      ...props,
    });
    await act(() => vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS));
    return {
      lookups,
      sources: () =>
        [...host.querySelectorAll("hyperframes-player")].map((p) => p.getAttribute("src")),
    };
  };
  const failedLoadShown = () =>
    document.querySelector('[data-testid="composition-preview-error"]') !== null;

  // fails without the fix: one failed token lookup loaded the sealed film without a token, where its files are refused.
  it("asks for the frame token again within its deadline and loads the sealed film under the one that comes", async () => {
    const answers: ({ token: string } | null)[] = [null, { token }];
    try {
      const { lookups, sources } = await sealedFilm(() => answers.shift() ?? null);
      expect(lookups).toHaveBeenCalledTimes(2);
      expect(sources()).toEqual([`/api/projects/demo/preview/~${token}?hf-doc=${TICKET.ticket}`]);
      expect(failedLoadShown()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: a token a busy server sent after 5 s failed the load, though it came well within the limit.
  it("loads a sealed film under a token its server answers late, within the player's load limit", async () => {
    vi.useFakeTimers();
    try {
      const late = () =>
        new Promise<Response>((done) => setTimeout(() => done(answered({ token })), 6_000));
      stubLookups(late);
      const { host } = await renderPlayer({
        directUrl: undefined,
        projectId: "demo",
        sandboxOrigin: "opaque",
      });
      await act(() => vi.advanceTimersByTimeAsync(6_000));
      expect(
        [...host.querySelectorAll("hyperframes-player")].map((p) => p.getAttribute("src")),
      ).toEqual([`/api/projects/demo/preview/~${token}?hf-doc=${TICKET.ticket}`]);
      expect(failedLoadShown()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: a token lookup that kept failing loaded the sealed film without a token.
  it("never loads a sealed film without its token: past the deadline it fails to load, and Retry preview asks again", async () => {
    let answer: { token: string } | null = null;
    try {
      const { sources } = await sealedFilm(() => answer);
      expect(sources()).toEqual([]);
      expect(failedLoadShown()).toBe(true);

      answer = { token };
      const retry = [...document.querySelectorAll("button")].find(
        (button) => button.textContent === "Retry preview",
      );
      if (!retry) throw new Error("retry action did not render");
      act(() => retry.click());
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(sources()).toEqual([
        `/api/projects/demo/preview/~${token}?_hfStudioRetry=1&hf-doc=${TICKET.ticket}`,
      ]);
      expect(failedLoadShown()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: a reload waited out the whole deadline for a token its own address already carried.
  it("mounts a reload at once under the token its address carries, while the token endpoint refuses", async () => {
    stubLookups(
      async () => answered(null),
      () => TICKET,
    );
    const { host } = await renderPlayer({
      directUrl: `/api/projects/demo/preview/~${token}?_t=2`,
      sandboxOrigin: "opaque",
    });
    await settle();
    expect(host.querySelector("hyperframes-player")?.getAttribute("src")).toBe(
      `/api/projects/demo/preview/~${token}?_t=2&hf-doc=${TICKET.ticket}`,
    );
  });

  // fails without the fix: one failed ticket lookup showed the sealed film unticketed, so no canvas edit landed.
  it("asks for the document ticket again within the deadline and loads the page under the one that comes", async () => {
    const tickets: unknown[] = [null, TICKET];
    try {
      const { sources } = await sealedFilm(
        () => ({ token }),
        () => tickets.shift() ?? null,
      );
      expect(sources()).toEqual([`/api/projects/demo/preview/~${token}?hf-doc=${TICKET.ticket}`]);
      expect(expectPreviewDocument).toHaveBeenLastCalledWith(shown().iframeElement, TICKET.secret);
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: with no ticket by the deadline the sealed film loaded anyway, refusing every edit.
  it("fails to load when no document ticket comes by the deadline, and Retry preview asks again", async () => {
    let ticket: unknown = null;
    try {
      const { sources } = await sealedFilm(
        () => ({ token }),
        () => ticket,
      );
      expect(sources()).toEqual([]);
      expect(failedLoadShown()).toBe(true);
      ticket = TICKET;
      const retry = [...document.querySelectorAll("button")].find(
        (button) => button.textContent === "Retry preview",
      );
      if (!retry) throw new Error("retry action did not render");
      act(() => retry.click());
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(sources()).toEqual([
        `/api/projects/demo/preview/~${token}?_hfStudioRetry=1&hf-doc=${TICKET.ticket}`,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  /** A sealed film primed with a stale token, so it shows at once and loads again in the background. */
  const staleFilm = async (tickets: () => unknown, props: Partial<PlayerProps> = {}) => {
    vi.useFakeTimers();
    stubLookups(async () => answered({ token }), tickets);
    primeFrameToken({ projectId: "demo", token: "S".repeat(43) });
    const { host, rerender } = await renderPlayer({
      directUrl: undefined,
      projectId: "demo",
      sandboxOrigin: "opaque",
      ...props,
    });
    await act(() => vi.advanceTimersByTimeAsync(0));
    const players = () => [...host.querySelectorAll<TestHyperframesPlayer>("hyperframes-player")];
    return { players, original: players()[0]!, rerender };
  };

  // fails without the fix: a background reload whose ticket never came covered the working preview with the failure.
  it("keeps the shown preview up when a background reload gets no document ticket", async () => {
    const tickets: unknown[] = [TICKET];
    try {
      const { players, original } = await staleFilm(() => tickets.shift() ?? null);
      await act(() => vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS));
      expect(players()).toEqual([original]);
      expect(failedLoadShown()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a Play pressed once a background reload takes the failed preview's place", async () => {
    const store = usePlayerStore.getState;
    try {
      const { players, original } = await staleFilm(() => TICKET, { isPlayTarget: true });
      const candidate = players().at(-1)!;
      act(() => {
        original.dispatchEvent(new CustomEvent("error", { detail: { message: "Took too long" } }));
      });
      expect(failedLoadShown()).toBe(true);
      store().setPlayWhenReady(true);
      expect(store().playWhenReady, "on the card").toBe(false);
      act(() => void candidate.dispatchEvent(new Event("painted")));
      expect(players()).toEqual([candidate]);
      expect(failedLoadShown()).toBe(false);
      store().setPlayWhenReady(true);
      expect(store().playWhenReady).toBe(true);
    } finally {
      store().setPlayWhenReady(false);
      vi.useRealTimers();
    }
  });

  // fails without the fix: a background reload's player that errored before it loaded covered the working preview.
  it("drops a background reload's player that fails before it loads, and keeps the shown preview", async () => {
    try {
      const { players, original } = await staleFilm(() => TICKET);
      const replacement = players().at(-1)!;
      expect(replacement).not.toBe(original);
      act(() => {
        replacement.dispatchEvent(new CustomEvent("error", { detail: { message: "refused" } }));
      });
      expect(players()).toEqual([original]);
      expect(failedLoadShown()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: a candidate was promoted on its frame's load, which an error page fires too, so its later
  // failure removed the working preview and covered the stage.
  it("keeps the shown preview when a background candidate loads an error page and then fails", async () => {
    try {
      const { players, original } = await staleFilm(() => TICKET);
      const candidate = players().at(-1)!;
      act(() => void candidate.iframeElement.dispatchEvent(new Event("load")));
      expect(original.isConnected).toBe(true);
      act(() => {
        candidate.dispatchEvent(new CustomEvent("error", { detail: { message: "502" } }));
      });
      expect(players()).toEqual([original]);
      expect(failedLoadShown()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: a candidate's own load deadline was the host's, so one that never came up stayed forever.
  it("gives a background candidate its own load deadline even when the host owns the shown one's", async () => {
    try {
      const { players, original } = await staleFilm(() => TICKET, { noLoadTimeout: true });
      expect(original.hasAttribute("no-load-timeout")).toBe(true);
      expect(players().at(-1)!.hasAttribute("no-load-timeout")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: dropping a candidate cleared the shown frame's asset check, so it never said it could
  // show.
  it("keeps the shown frame's asset check when a background candidate is dropped", async () => {
    const onReadyToShowChange = vi.fn();
    try {
      const { players, original } = await staleFilm(() => TICKET, { onReadyToShowChange });
      act(() => {
        original.iframeElement.dispatchEvent(new Event("load"));
        original.dispatchEvent(new Event("ready"));
        original.dispatchEvent(new Event("painted"));
      });
      act(() => {
        players()
          .at(-1)!
          .dispatchEvent(new CustomEvent("error", { detail: { message: "502" } }));
      });
      await act(() => vi.advanceTimersByTimeAsync(11_000));
      expect(onReadyToShowChange).toHaveBeenLastCalledWith(true);
    } finally {
      vi.useRealTimers();
    }
  });

  /** Ticket lookups held until the test releases each, in order; token lookups answer at once. */
  const heldTickets = () => {
    const held: ((ticket: unknown) => void)[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input).endsWith("/preview-ticket")
        ? new Promise<Response>((done) => held.push((ticket) => done(answered(ticket))))
        : answered({ token }),
    );
    return held;
  };

  // fails without the fix: a Retry whose candidate was already up could still take over after the next Retry began.
  it("retires a Retry's candidate when the next Retry starts, so it never takes over", async () => {
    vi.useFakeTimers();
    try {
      const held = heldTickets();
      await renderPlayer({ directUrl: undefined, projectId: "demo", sandboxOrigin: "opaque" });
      await act(async () => held[0]?.(TICKET));
      const original = shown();
      act(
        () => void original.dispatchEvent(new CustomEvent("error", { detail: { message: "x" } })),
      );
      act(() =>
        [...document.querySelectorAll("button")]
          .find((b) => b.textContent === "Retry preview")!
          .click(),
      );
      await act(async () => held[1]?.(TICKET));
      const first = shown();
      expect(first).not.toBe(original);
      act(
        () => void original.dispatchEvent(new CustomEvent("error", { detail: { message: "y" } })),
      );
      act(() =>
        [...document.querySelectorAll("button")]
          .find((b) => b.textContent === "Retry preview")!
          .click(),
      );
      expect(first.isConnected).toBe(false);
      act(() => void first.dispatchEvent(new Event("painted")));
      expect(original.isConnected).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: an earlier Retry whose ticket answered after the next Retry began still mounted.
  it("ignores an earlier Retry's ticket that answers after the next Retry began", async () => {
    vi.useFakeTimers();
    try {
      const held = heldTickets();
      await renderPlayer({ directUrl: undefined, projectId: "demo", sandboxOrigin: "opaque" });
      await act(async () => held[0]?.(TICKET));
      const original = shown();
      const retry = () =>
        act(() =>
          [...document.querySelectorAll("button")]
            .find((b) => b.textContent === "Retry preview")!
            .click(),
        );
      act(
        () => void original.dispatchEvent(new CustomEvent("error", { detail: { message: "x" } })),
      );
      retry();
      act(
        () => void original.dispatchEvent(new CustomEvent("error", { detail: { message: "y" } })),
      );
      retry();
      await act(async () => held[1]?.(TICKET));
      expect(shown()).toBe(original);
      await act(async () => held[2]?.(TICKET));
      expect(shown().getAttribute("src")).toContain("_hfStudioRetry=2");
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: a candidate took over at a sealed page's static `ready`, so its start-up error that followed
  // left no working preview.
  it("keeps the shown preview when a background candidate is ready from its static read and then fails", async () => {
    try {
      const { players, original } = await staleFilm(() => TICKET);
      const candidate = players().at(-1)!;
      act(() => void candidate.dispatchEvent(new Event("ready")));
      expect(original.isConnected).toBe(true);
      act(() => {
        candidate.dispatchEvent(new CustomEvent("error", { detail: { message: "startup" } }));
      });
      expect(players()).toEqual([original]);
      expect(failedLoadShown()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: the still-shown first load reported its paint as the hidden candidate's load.
  it("reports the shown frame's paint as its own load while a candidate loads", async () => {
    const onPainted = vi.fn();
    try {
      const { players, original } = await staleFilm(() => TICKET, { onPainted });
      expect(players()).toHaveLength(2);
      act(() => void original.dispatchEvent(new Event("painted")));
      expect(onPainted).toHaveBeenLastCalledWith(
        expect.objectContaining({ iframe: original.iframeElement, loadId: 1 }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: a stale primed token found before the first frame showed started a background load, so the
  // first load's ticket was dropped and a background failure left no preview and no Retry.
  it("keeps a token refreshed before anything shows on the first load, under the fresh token", async () => {
    vi.useFakeTimers();
    try {
      const held = heldTickets();
      primeFrameToken({ projectId: "demo", token: "S".repeat(43) });
      await renderPlayer({ directUrl: undefined, projectId: "demo", sandboxOrigin: "opaque" });
      await act(() => vi.advanceTimersByTimeAsync(0));
      await act(async () => held[0]?.(TICKET));
      await act(() => vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS));
      expect(document.querySelector("hyperframes-player")?.getAttribute("src")).toBe(
        `/api/projects/demo/preview/~${token}?hf-doc=${TICKET.ticket}`,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: the same refresh moved the failure to a background load, which never shows one.
  it("fails to load with Retry when the first load's ticket never comes after a token refresh", async () => {
    vi.useFakeTimers();
    try {
      heldTickets();
      primeFrameToken({ projectId: "demo", token: "S".repeat(43) });
      await renderPlayer({ directUrl: undefined, projectId: "demo", sandboxOrigin: "opaque" });
      await act(() => vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS));
      expect(failedLoadShown()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: a Retry candidate took over at its static `ready` and its start-up error left no preview.
  it("keeps the shown frame when a Retry's candidate is ready from its static read and then fails", async () => {
    const { host, player } = await mountPlayer();
    act(() => void player.dispatchEvent(new CustomEvent("error", { detail: { message: "x" } })));
    act(() =>
      [...host.querySelectorAll("button")].find((b) => b.textContent === "Retry preview")!.click(),
    );
    const retried = [...host.querySelectorAll<TestHyperframesPlayer>("hyperframes-player")].at(-1)!;
    act(() => void retried.dispatchEvent(new Event("ready")));
    expect(player.isConnected).toBe(true);
    act(() => void retried.dispatchEvent(new CustomEvent("error", { detail: { message: "y" } })));
    expect(player.isConnected).toBe(true);
    expect(retried.isConnected).toBe(false);
    expect(host.querySelector('[data-testid="composition-preview-error"]')).not.toBeNull();
  });

  const retryAfterFailure = async () => {
    const { host, player } = await mountPlayer();
    act(() => void player.dispatchEvent(new CustomEvent("error", { detail: { message: "x" } })));
    act(() =>
      [...host.querySelectorAll("button")].find((b) => b.textContent === "Retry preview")!.click(),
    );
    const retried = [...host.querySelectorAll<TestHyperframesPlayer>("hyperframes-player")].at(-1)!;
    act(() => {
      retried.dispatchEvent(new CustomEvent("ready", { detail: { loadLimitMs: 30_000 } }));
    });
    return { player, retried };
  };

  // fails without the fix: nothing timed a candidate past its static ready, so a Retry that never painted hung.
  it("drops a Retry's candidate that is ready but never paints within the player's load limit, and offers Retry again", async () => {
    vi.useFakeTimers();
    try {
      const { player, retried } = await retryAfterFailure();
      await act(() => vi.advanceTimersByTimeAsync(29_999));
      expect(retried.isConnected).toBe(true);
      expect(failedLoadShown()).toBe(false);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(retried.isConnected).toBe(false);
      expect(player.isConnected).toBe(true);
      expect(failedLoadShown()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a Retry's candidate that paints within the load limit past that limit", async () => {
    vi.useFakeTimers();
    try {
      const { player, retried } = await retryAfterFailure();
      act(() => void retried.dispatchEvent(new Event("painted")));
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(retried.isConnected).toBe(true);
      expect(player.isConnected).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: Retry fell back to the first read's token, not the fresher one the first player loaded.
  it("falls back on Retry preview to the token the first player loaded under, not the one it replaced", async () => {
    vi.useFakeTimers();
    try {
      let tokenAnswers = true;
      const held: ((ticket: unknown) => void)[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
        String(input).endsWith("/preview-ticket")
          ? new Promise<Response>((done) => held.push((ticket) => done(answered(ticket))))
          : answered(tokenAnswers ? { token } : null),
      );
      primeFrameToken({ projectId: "demo", token: "S".repeat(43) });
      const { host } = await renderPlayer({
        directUrl: undefined,
        projectId: "demo",
        sandboxOrigin: "opaque",
      });
      await act(() => vi.advanceTimersByTimeAsync(0));
      await act(async () => held[0]?.(TICKET));
      const first = shown();
      expect(first.getAttribute("src")).toContain(`/preview/~${token}?`);
      act(() => void first.dispatchEvent(new CustomEvent("error", { detail: { message: "x" } })));
      tokenAnswers = false;
      act(() =>
        [...host.querySelectorAll("button")]
          .find((b) => b.textContent === "Retry preview")!
          .click(),
      );
      await act(async () => held[1]?.(TICKET));
      await act(() => vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS));
      expect(shown()).not.toBe(first);
      expect(shown().getAttribute("src")).toBe(
        `/api/projects/demo/preview/~${token}?_hfStudioRetry=1&hf-doc=${TICKET.ticket}`,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: a replacement that painted after its host made the slot live went to the shadow ref.
  it("hands a replacement that paints after its host swapped the ref to the current ref", async () => {
    const shadowRef = vi.fn();
    const liveRef = vi.fn();
    try {
      const { players, rerender } = await staleFilm(() => TICKET, { ref: shadowRef });
      await rerender({ ref: liveRef });
      const replacement = players().at(-1)!;
      act(() => void replacement.dispatchEvent(new Event("painted")));
      expect(liveRef.mock.lastCall?.[0]).toBe(replacement.iframeElement);
      expect(shadowRef.mock.calls.map(([frame]) => frame)).not.toContain(replacement.iframeElement);
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: a Retry's ticket lookup kept retrying after the next Retry replaced it.
  it("stops a Retry's pending ticket lookup when the next Retry begins", async () => {
    vi.useFakeTimers();
    try {
      const held = heldTickets();
      const signals: AbortSignal[] = [];
      const fetch = vi.mocked(globalThis.fetch);
      const answer = fetch.getMockImplementation()!;
      fetch.mockImplementation((input, init) => {
        if (String(input).endsWith("/preview-ticket") && init?.signal) signals.push(init.signal);
        return answer(input, init);
      });
      await renderPlayer({ directUrl: undefined, projectId: "demo", sandboxOrigin: "opaque" });
      await act(async () => held[0]?.(TICKET));
      const retry = () =>
        act(() =>
          [...document.querySelectorAll("button")]
            .find((b) => b.textContent === "Retry preview")!
            .click(),
        );
      act(() => void shown().dispatchEvent(new CustomEvent("error", { detail: { message: "x" } })));
      const before = signals.length;
      retry();
      await act(() => vi.advanceTimersByTimeAsync(0));
      const firstRetry = signals.slice(before);
      expect(firstRetry.length).toBeGreaterThan(0);
      act(() => void shown().dispatchEvent(new CustomEvent("error", { detail: { message: "y" } })));
      retry();
      expect(firstRetry.every((signal) => signal.aborted)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: the owner heard a generic failure, so a shadow reload was dropped instead of asked again.
  it("tells its owner a token or ticket that never came took too long to load", async () => {
    const onPreviewError = vi.fn();
    try {
      await sealedFilm(
        () => ({ token }),
        () => null,
        { onPreviewError },
      );
      expect(onPreviewError).toHaveBeenCalledWith(READY_TIMEOUT_CAUSE);
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: Retry's ticket lookup began only once its token came, so a late token doubled the wait.
  it("gives Retry preview's token and ticket one shared deadline", async () => {
    vi.useFakeTimers();
    try {
      const tickets: unknown[] = [TICKET];
      stubLookups(
        () =>
          new Promise<Response>((done) =>
            setTimeout(() => done(answered({ token })), LOOKUP_DEADLINE_MS - 100),
          ),
        () => tickets.shift() ?? null,
      );
      await renderPlayer({ directUrl: undefined, projectId: "demo", sandboxOrigin: "opaque" });
      await act(() => vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS - 100));
      retryAfterError();
      await act(() => vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS + 100));
      expect(failedLoadShown()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: a left preview kept asking for its token until the deadline.
  it("stops asking for the frame token once the preview is left", async () => {
    vi.useFakeTimers();
    try {
      const lookups = stubLookups(async () => answered(null));
      await renderPlayer({ directUrl: undefined, projectId: "demo", sandboxOrigin: "opaque" });
      await act(() => vi.advanceTimersByTimeAsync(600));
      const asked = lookups.mock.calls.length;
      expect(asked).toBeGreaterThan(0);
      act(() => root?.unmount());
      root = null;
      await vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS);
      expect(lookups).toHaveBeenCalledTimes(asked);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the seal a host puts on the player from its ref", async () => {
    const seal = (iframe: HTMLIFrameElement | null) =>
      iframe && playersMade.at(-1)?.setAttribute("sandbox-origin", "opaque");
    const { player } = await mountPlayer({ ref: seal });
    await settle();
    expect(player.getAttribute("sandbox-origin")).toBe("opaque");
  });

  it("leaves a same-origin preview on its plain path without asking for a token", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const { player } = await mountPlayer();
    await settle();
    expect(player.hasAttribute("sandbox-origin")).toBe(false);
    expect(player.getAttribute("src")).toBe("/api/projects/demo/preview");
    expect(fetch).not.toHaveBeenCalled();
  });

  // fails without the fix: the player read the sealed preview before loading it, after the editor's first render.
  it("vouches that the sealed project preview it builds carries the runtime", async () => {
    stubFrameToken({ token });
    const { player } = await mountPlayer({
      directUrl: undefined,
      projectId: "demo",
      sandboxOrigin: "opaque",
    });
    await settle();
    expect(player.getAttribute("src")).toBe(
      `/api/projects/demo/preview/~${token}?hf-doc=${TICKET.ticket}`,
    );
    expect(player.hasAttribute("src-carries-runtime")).toBe(true);
  });

  it("vouches for no page a host hands it directly", async () => {
    stubFrameToken({ token });
    const { player } = await mountPlayer({ sandboxOrigin: "opaque" });
    await settle();
    expect(player.hasAttribute("src-carries-runtime")).toBe(false);
  });

  it("vouches for nothing on an unsealed preview", async () => {
    const { player } = await mountPlayer({ directUrl: undefined, projectId: "demo" });
    await settle();
    expect(player.hasAttribute("src-carries-runtime")).toBe(false);
  });
});

describe("callbacks after the player is already mounted", () => {
  it("runs the latest onLoad on a later load, not the one captured at mount", async () => {
    const first = vi.fn();
    const second = vi.fn();
    const { player, rerender } = await mountPlayer({ onLoad: first });
    await rerender({ onLoad: second });

    act(
      () => void (player as TestHyperframesPlayer).iframeElement.dispatchEvent(new Event("load")),
    );

    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
  });

  it("loads the preview on the runtime's ready while a stalled font holds the window's load", async () => {
    const onLoad = vi.fn();
    const { player } = await mountPlayer({ onLoad });
    const iframe = (player as TestHyperframesPlayer).iframeElement;
    let page = {};
    Object.defineProperty(iframe, "contentDocument", { get: () => page });
    Object.defineProperty(iframe, "contentWindow", { get: () => ({ __playerReady: true }) });
    const announced = vi.fn();
    onPreviewDocumentLoaded(iframe, announced);

    act(() => void player.dispatchEvent(new Event("ready")));
    expect(onLoad).toHaveBeenCalledTimes(1);

    act(() => void iframe.dispatchEvent(new Event("load")));
    act(() => void player.dispatchEvent(new Event("ready")));
    expect(onLoad).toHaveBeenCalledTimes(1);

    page = {};
    act(() => void player.dispatchEvent(new Event("ready")));
    expect(onLoad).toHaveBeenCalledTimes(2);
    expect(announced).toHaveBeenCalledTimes(2);
  });

  it("leaves a ready that arrives before the page's runtime boots to the page's own load", async () => {
    const onLoad = vi.fn();
    const { player } = await mountPlayer({ onLoad });
    const iframe = (player as TestHyperframesPlayer).iframeElement;
    const page = {};
    let runtime: { __playerReady?: boolean } = {};
    Object.defineProperty(iframe, "contentDocument", { get: () => page });
    Object.defineProperty(iframe, "contentWindow", { get: () => runtime });

    act(() => void player.dispatchEvent(new Event("ready")));
    expect(onLoad).not.toHaveBeenCalled();

    act(() => void iframe.dispatchEvent(new Event("load")));
    expect(onLoad).toHaveBeenCalledTimes(1);

    runtime = { __playerReady: true };
    act(() => void player.dispatchEvent(new Event("ready")));
    expect(onLoad).toHaveBeenCalledTimes(1);
  });

  it("reports the preview error cause", async () => {
    const onPreviewError = vi.fn();
    const { player } = await mountPlayer({ onPreviewError });
    act(() => {
      player.dispatchEvent(new CustomEvent("error", { detail: { message: "boom" } }));
    });
    expect(onPreviewError).toHaveBeenCalledWith("boom");
  });

  // fails without the fix: the frame's load cleared a startup failure its runtime never recovered from.
  it("keeps a startup failure on the shown preview when its frame loads after it, until it comes ready", async () => {
    const { host, player } = await mountPlayer();
    const failure = () => host.querySelector('[data-testid="composition-preview-error"]');
    act(() => void player.dispatchEvent(new CustomEvent("error", { detail: { message: "boom" } })));
    act(() => void player.iframeElement.dispatchEvent(new Event("load")));
    expect(failure()).not.toBeNull();
    act(() => void player.dispatchEvent(new Event("ready")));
    expect(failure()).toBeNull();
  });

  // fails without the fix: paint called the onPainted of the mount, which a host may since have replaced.
  it("reports a paint to the current onPainted, not the one it was mounted with", async () => {
    const mounted = vi.fn();
    const current = vi.fn();
    const { player, rerender } = await mountPlayer({ onPainted: mounted });
    await rerender({ onPainted: current });
    act(() => void player.dispatchEvent(new Event("painted")));
    expect(mounted).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledTimes(1);
  });
});

describe("ready to show", () => {
  const loadAndReady = (player: TestHyperframesPlayer) =>
    act(() => {
      player.iframeElement.dispatchEvent(new Event("load"));
      player.dispatchEvent(new Event("ready"));
    });
  const shaderState = (player: TestHyperframesPlayer, loading: boolean) =>
    act(() => {
      player.dispatchEvent(
        new CustomEvent("shadertransitionstate", {
          detail: { state: { loading, ready: !loading } },
        }),
      );
    });

  const painted = (player: TestHyperframesPlayer) =>
    act(() => void player.dispatchEvent(new Event("painted")));

  it("waits two animation frames before notifying that the preview can show", async () => {
    const callbacks: FrameRequestCallback[] = [];
    const requestAnimationFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        callbacks.push(callback);
        return callbacks.length;
      });
    try {
      const onReadyToShowChange = vi.fn();
      const { player } = await mountPlayer({ onReadyToShowChange });
      const el = player as TestHyperframesPlayer;

      loadAndReady(el);
      painted(el);
      await flushEffects();
      expect(onReadyToShowChange).not.toHaveBeenCalledWith(true);
      expect(callbacks).toHaveLength(1);

      act(() => callbacks.shift()?.(0));
      await flushEffects();
      expect(onReadyToShowChange).not.toHaveBeenCalledWith(true);
      expect(callbacks).toHaveLength(1);

      act(() => callbacks.shift()?.(16));
      await flushEffects();
      expect(onReadyToShowChange).toHaveBeenLastCalledWith(true);
    } finally {
      requestAnimationFrame.mockRestore();
    }
  });

  it("promotes only once the player reports painted, not at ready or assetsready", async () => {
    const onReadyToShowChange = vi.fn();
    const { player } = await mountPlayer({ onReadyToShowChange });
    const el = player as TestHyperframesPlayer;

    loadAndReady(el);
    await twoFrames();
    expect(onReadyToShowChange).not.toHaveBeenCalledWith(true);

    act(() => void el.dispatchEvent(new Event("assetsready")));
    await twoFrames();
    expect(onReadyToShowChange).not.toHaveBeenCalledWith(true);

    painted(el);
    await twoFrames();
    expect(onReadyToShowChange).toHaveBeenLastCalledWith(true);

    act(() => void el.iframeElement.dispatchEvent(new Event("load")));
    expect(onReadyToShowChange).toHaveBeenLastCalledWith(false);
  });

  it("can show a document whose player was ready and painted before its load event", async () => {
    const onReadyToShowChange = vi.fn();
    const { player } = await mountPlayer({ onReadyToShowChange });
    const el = Object.assign(player as TestHyperframesPlayer, { ready: true, painted: true });

    act(() => {
      el.dispatchEvent(new Event("ready"));
      el.dispatchEvent(new Event("painted"));
      el.iframeElement.dispatchEvent(new Event("load"));
    });
    await twoFrames();
    expect(onReadyToShowChange).toHaveBeenLastCalledWith(true);

    for (const state of [
      { ready: false, painted: true },
      { ready: true, painted: false },
    ]) {
      Object.assign(el, state);
      act(() => void el.iframeElement.dispatchEvent(new Event("load")));
      expect(onReadyToShowChange).toHaveBeenLastCalledWith(false);
    }
  });

  it("marks the preview booted when it can show and play, not at ready", async () => {
    usePlayerStore.setState({ previewBooted: false });
    const { player } = await mountPlayer({});
    const el = player as TestHyperframesPlayer;

    loadAndReady(el);
    act(() => void el.dispatchEvent(new Event("assetsready")));
    await twoFrames();
    expect(usePlayerStore.getState().previewBooted).toBe(false);

    painted(el);
    await twoFrames();
    expect(usePlayerStore.getState().previewBooted).toBe(true);
  });

  it("marks the preview booted at its first frame while media is still buffering", async () => {
    usePlayerStore.setState({ previewBooted: false });
    const onReadyToShowChange = vi.fn();
    const { player } = await mountPlayer({ onReadyToShowChange });
    const el = player as TestHyperframesPlayer;
    document.body.appendChild(el.iframeElement);
    const doc = el.iframeElement.contentDocument!;
    const audio = doc.createElement("audio");
    Object.defineProperty(audio, "readyState", { value: 0, configurable: true });
    Object.defineProperty(audio, "networkState", { value: 2, configurable: true });
    doc.body.appendChild(audio);

    loadAndReady(el);
    painted(el);
    await twoFrames();
    expect(onReadyToShowChange).not.toHaveBeenCalledWith(true);
    expect(usePlayerStore.getState().previewBooted).toBe(true);
  });

  /** A first load whose one audio has no data yet: Studio's asset wait. */
  async function loadWithUnloadedMedia(props: Partial<PlayerProps>) {
    const { host, player } = await mountPlayer(props);
    const el = player as TestHyperframesPlayer;
    document.body.appendChild(el.iframeElement);
    const doc = el.iframeElement.contentDocument!;
    const audio = doc.createElement("audio");
    Object.defineProperty(audio, "readyState", { value: 0, configurable: true });
    Object.defineProperty(audio, "networkState", { value: 2, configurable: true });
    doc.body.appendChild(audio);
    loadAndReady(el);
    painted(el);
    await flushEffects();
    return host;
  }

  it("keeps its asset wait on a later load that only skips the composition cover", async () => {
    const host = await loadWithUnloadedMedia({ suppressLoadingOverlay: true });
    expect(host.textContent).toContain("Preparing preview assets");
  });

  it("draws no loader of its own when the host draws one, and still says the preview is loading", async () => {
    const onCompositionLoadingChange = vi.fn();
    const host = await loadWithUnloadedMedia({
      suppressLoadingOverlay: false,
      loadingUi: "host",
      onCompositionLoadingChange,
    });
    expect(host.textContent).not.toContain("Preparing preview assets");
    expect(host.textContent).not.toContain("Loading composition");
    expect(onCompositionLoadingChange).toHaveBeenLastCalledWith(true);
  });

  it("stops deferring editing work when the preview never shows", async () => {
    vi.useFakeTimers();
    try {
      usePlayerStore.setState({ previewBooted: false });
      await mountPlayer({});
      act(() => void vi.advanceTimersByTime(4999));
      expect(usePlayerStore.getState().previewBooted).toBe(false);
      act(() => void vi.advanceTimersByTime(1));
      expect(usePlayerStore.getState().previewBooted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports the document start time with the painted iframe", async () => {
    const onPainted = vi.fn();
    const now = vi.spyOn(performance, "now").mockReturnValue(100);
    const { player } = await mountPlayer({ onPainted });

    painted(player as TestHyperframesPlayer);

    expect(onPainted).toHaveBeenCalledWith({
      iframe: (player as TestHyperframesPlayer).iframeElement,
      startedAt: 100,
      loadId: 1,
    });
    now.mockRestore();
  });

  it("holds while the shader transition loader is up and fires once it clears", async () => {
    const onReadyToShowChange = vi.fn();
    const { player } = await mountPlayer({ onReadyToShowChange });
    const el = player as TestHyperframesPlayer;

    shaderState(el, true);
    loadAndReady(el);
    shaderState(el, true);
    await twoFrames();
    expect(onReadyToShowChange).not.toHaveBeenCalledWith(true);

    shaderState(el, false);
    painted(el);
    await twoFrames();
    expect(onReadyToShowChange).toHaveBeenLastCalledWith(true);

    shaderState(el, true);
    expect(onReadyToShowChange).toHaveBeenLastCalledWith(false);
  });

  // fails without the fix: a reload waited for every transition to warm, which outlasts its budget on slow machines.
  it("lets a reload's player show while its shader transitions warm, under the player's own card", async () => {
    const onReadyToShowChange = vi.fn();
    const { player } = await mountPlayer({ onReadyToShowChange, readyWhileShaderWarms: true });
    const el = player as TestHyperframesPlayer;

    loadAndReady(el);
    await twoFrames();
    expect(onReadyToShowChange).not.toHaveBeenCalledWith(true);

    shaderState(el, true);
    await twoFrames();
    expect(onReadyToShowChange).toHaveBeenLastCalledWith(true);
  });

  it("does not fire for a document that failed to load", async () => {
    const onReadyToShowChange = vi.fn();
    const { player } = await mountPlayer({ onReadyToShowChange });
    act(() => {
      player.dispatchEvent(new CustomEvent("error", { detail: { message: "boom" } }));
    });
    await twoFrames();
    expect(onReadyToShowChange).not.toHaveBeenCalledWith(true);
  });
});

describe("preview canvas chrome", () => {
  it("does not paint Studio chrome on the scaled composition iframe", async () => {
    const { player } = await mountPlayer();
    const injectedStyles = Array.from(player.shadowRoot?.querySelectorAll("style") ?? []);

    expect(injectedStyles.some((style) => style.textContent?.includes("box-shadow"))).toBe(false);
  });
});

describe("composition loading overlay", () => {
  it("shows while the composition is loading", () => {
    expect(shouldShowCompositionLoadingOverlay(true)).toBe(true);
  });

  it("hides after the composition is ready", () => {
    expect(shouldShowCompositionLoadingOverlay(false)).toBe(false);
  });

  it("keeps the asset overlay up while media is still buffering", () => {
    const { audio, iframe } = createAudioIframe();
    Object.defineProperty(audio, "readyState", {
      value: 0,
      configurable: true,
    });
    Object.defineProperty(audio, "networkState", {
      value: 2,
      configurable: true,
    });

    expect(hasUnloadedAssets(iframe, false)).toBe(true);

    iframe.remove();
  });

  it("does not keep the asset overlay stuck on failed media sources", () => {
    const { audio, iframe } = createAudioIframe();
    Object.defineProperty(audio, "error", {
      value: { code: 4, message: "format error" },
      configurable: true,
    });
    Object.defineProperty(audio, "readyState", {
      value: 0,
      configurable: true,
    });
    Object.defineProperty(audio, "networkState", {
      value: 3,
      configurable: true,
    });

    expect(hasUnloadedAssets(iframe, false)).toBe(false);

    iframe.remove();
  });
});

describe("accelerated canvases", () => {
  it("are tracked in Studio's window, whose prototype a preview canvas gets when Studio reaches it first", () => {
    expect("__hfAccelTracked" in HTMLCanvasElement.prototype.getContext).toBe(true);
    expect(Reflect.get(window, "__hfAcceleratedCanvases")).toBeInstanceOf(WeakSet);
  });
});
