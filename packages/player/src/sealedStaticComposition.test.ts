import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLimitMs, timelineNotFound } from "./composition-probe.js";

const LIMIT = loadLimitMs();

type Player = HTMLElement & {
  ready: boolean;
  duration: number;
  iframeElement: HTMLIFrameElement;
  probe: { markNavigation(): void; loadedBeforeRuntime(runtimeAskedAgain: boolean): void };
  _onIframeLoad(): void;
};

const FILM = "/api/projects/p/preview/film";
const THROWN = "Uncaught ReferenceError: missingFunction is not defined";

/** What a runtime that can be asked for its timeline again sends with every message. */
const ANNOUNCES = {
  protocolVersion: 1,
  fps: { numerator: 30, denominator: 1 },
  capabilities: ["seconds-time", "announce-timeline"],
};

/** A player whose frame is sealed as the browser seals it: its window posts, its document can't be read. */
function framedPlayer(sealed = true, loaded = true) {
  const player = document.createElement("hyperframes-player") as Player;
  player.setAttribute("sandbox-origin", "");
  document.body.appendChild(player);
  const frame = player.iframeElement;
  if (sealed) Object.defineProperty(frame, "contentDocument", { value: null, configurable: true });
  const events: string[] = [];
  player.addEventListener("error", (event: Event) =>
    events.push(`error ${(event as CustomEvent<{ message?: string }>).detail?.message}`),
  );
  player.addEventListener("ready", () => events.push("ready"));
  if (loaded) player._onIframeLoad();
  const post = (
    data: Record<string, unknown>,
    source: MessageEventSource | null = frame.contentWindow,
  ) =>
    window.dispatchEvent(
      new MessageEvent("message", { source, data: { source: "hf-preview", ...data } }),
    );
  const postStatic = (over: Record<string, unknown> = {}, source?: MessageEventSource | null) =>
    post(
      { type: "static-composition", durationSeconds: 4, width: 1080, height: 1920, ...over },
      source,
    );
  const postTimeline = (over: Record<string, unknown> = {}) =>
    post({ type: "timeline", durationInFrames: 180, durationSeconds: 6, ...over });
  const postError = (message: string) => post({ type: "preview-error", message });
  return { player, events, postStatic, postTimeline, postError };
}

describe("a sealed film whose runtime boots late", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    await import("./hyperframes-player.js");
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  // fails without the fix: a sealed player could only wait for the runtime's timeline, so a film whose runtime booted
  // at 10 s showed "Composition timeline not found after 8s" while the same film unsealed was ready from its document.
  it("is ready from its document's static read, with no load error, and the runtime's timeline still lands", () => {
    const { player, events, postStatic, postTimeline } = framedPlayer();
    vi.advanceTimersByTime(1000);
    postStatic();
    expect(events).toEqual(["ready"]);
    expect(player.duration).toBe(4);
    vi.advanceTimersByTime(9000);
    expect(events).toEqual(["ready"]);
    postTimeline();
    expect(events).toEqual(["ready"]);
    expect(player.duration).toBe(6);
  });

  // fails without the fix: the static read made the player ready and ended its load, so the frame's own start-up
  // error was never reported and a host waited out its whole deadline, where an unsealed player fails at load.
  it("fails with the frame's error, never ready, when the page broke before its static read", () => {
    const { player, events, postStatic, postError } = framedPlayer(true, false);
    player.probe.markNavigation();
    postError(THROWN);
    postStatic();
    player._onIframeLoad();
    vi.advanceTimersByTime(LIMIT);
    expect(events).toEqual([`error ${THROWN}`]);
    expect(player.ready).toBe(false);
  });

  // fails without the fix: the static read stopped the poll the frame's load had just started, and nothing restarted
  // it, so the player raised nothing and a host waited out its whole deadline.
  it("fails with the frame's error when its static read arrives after its load, before the first poll", () => {
    const { player, events, postStatic, postError } = framedPlayer(true, false);
    player.probe.markNavigation();
    postError(THROWN);
    player._onIframeLoad();
    postStatic();
    vi.advanceTimersByTime(LIMIT);
    expect(events).toEqual([`error ${THROWN}`]); // received []
  });

  it("fails with the frame's error when the page breaks after its static read, before its runtime reports", () => {
    const { events, postStatic, postError, postTimeline } = framedPlayer();
    postStatic();
    postError(THROWN);
    postTimeline();
    postError("a later error");
    expect(events).toEqual(["ready", `error ${THROWN}`]);
  });

  // fails without the fix: the player failed on the posted error at once, though the film went on to boot; an unsealed
  // player first looks for errors after the load, so the same film loaded.
  it("loads a film whose script threw before the page's load when its runtime still reports by then", () => {
    const { player, events, postStatic, postError, postTimeline } = framedPlayer(true, false);
    player.probe.markNavigation();
    postStatic();
    postError(THROWN);
    postTimeline();
    player._onIframeLoad();
    vi.advanceTimersByTime(LIMIT);
    expect(events).toEqual(["ready"]); // received ["ready", "error ..."]
    expect(player.duration).toBe(6);
  });

  it("loads that film when its runtime reports right after the load, before the first poll", () => {
    const { player, events, postStatic, postError, postTimeline } = framedPlayer(true, false);
    player.probe.markNavigation();
    postStatic();
    postError(THROWN);
    player._onIframeLoad();
    postTimeline();
    vi.advanceTimersByTime(LIMIT);
    expect(events).toEqual(["ready"]);
  });

  it("fails that film at the first poll after the load when its runtime never reports", () => {
    const { player, events, postStatic, postError } = framedPlayer(true, false);
    player.probe.markNavigation();
    postStatic();
    postError(THROWN);
    expect(events).toEqual(["ready"]);
    player._onIframeLoad();
    vi.advanceTimersByTime(200);
    expect(events).toEqual(["ready", `error ${THROWN}`]);
  });

  it("fails that film at the load limit when its page never finishes loading", () => {
    const { player, events, postStatic, postError } = framedPlayer(true, false);
    player.probe.markNavigation();
    postStatic();
    postError(THROWN);
    vi.advanceTimersByTime(LIMIT - 1);
    expect(events).toEqual(["ready"]);
    vi.advanceTimersByTime(201);
    expect(events).toEqual(["ready", `error ${THROWN}`]);
  });

  // fails without the fix: the player took the old page's read, error and load as the new film's.
  it("loads that film when the page before it reports and loads while the film's own page is being read", async () => {
    const { player, events, postStatic, postError, postTimeline } = framedPlayer(true, false);
    const page = new TextEncoder().encode(`<script src="/hyperframe.runtime.iife.js"></script>`);
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      type: "basic",
      headers: new Headers({ "content-type": "text/html" }),
      arrayBuffer: async () => page.buffer,
    } as unknown as Response);
    player.setAttribute("src", FILM);
    postStatic({ durationSeconds: 9 });
    postError("Uncaught Error: the old page's own");
    player._onIframeLoad();
    expect(events).toEqual([]);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(player.iframeElement.getAttribute("src")).toContain(FILM);
    postStatic();
    postError(THROWN);
    postTimeline();
    player._onIframeLoad();
    vi.advanceTimersByTime(LIMIT);
    expect(events).toEqual(["ready"]); // received ["ready", "error ..."]
  });

  it("fails at once when the page breaks after its load", () => {
    const { player, events, postStatic, postError } = framedPlayer(true, false);
    player.probe.markNavigation();
    postStatic();
    player._onIframeLoad();
    postError(THROWN);
    expect(events).toEqual(["ready", `error ${THROWN}`]);
  });

  it("fails at once when a page that first reports after its load then breaks", () => {
    const { player, events, postStatic, postError } = framedPlayer(true, false);
    player.probe.markNavigation();
    player._onIframeLoad();
    postStatic();
    postError(THROWN);
    expect(events).toEqual(["ready", `error ${THROWN}`]);
  });

  it("waits for each page's own load when src changes after one that loaded", () => {
    const { player, events, postStatic, postError, postTimeline } = framedPlayer(true, false);
    player.setAttribute("src-carries-runtime", "");
    for (const src of [FILM, `${FILM}?v=2`]) {
      player.setAttribute("src", src);
      postStatic();
      postError(THROWN);
      postTimeline();
      player._onIframeLoad();
      vi.advanceTimersByTime(LIMIT);
    }
    expect(events).toEqual(["ready", "ready"]);
  });

  // fails without the fix: the player set the runtime's early timeline aside to ask again at the load, and failed on
  // the script's error if the answer took longer than one poll.
  it("waits for the runtime it asks again at the load, however long the answer takes", () => {
    const { player, events, postStatic, postError, postTimeline } = framedPlayer(true, false);
    player.setAttribute("src-carries-runtime", "");
    player.setAttribute("src", FILM);
    postStatic();
    postError(THROWN);
    postTimeline(ANNOUNCES);
    player._onIframeLoad();
    vi.advanceTimersByTime(2000);
    expect(events).toEqual(["ready"]); // received ["ready", "error ..."]
    postTimeline(ANNOUNCES);
    vi.advanceTimersByTime(LIMIT);
    expect(events).toEqual(["ready"]);
    expect(player.duration).toBe(6);
  });

  it("waits for that answer too when the script breaks after the load, as its runtime had already reported", () => {
    const { player, events, postStatic, postError, postTimeline } = framedPlayer(true, false);
    player.setAttribute("src-carries-runtime", "");
    player.setAttribute("src", FILM);
    postStatic();
    postTimeline(ANNOUNCES);
    player._onIframeLoad();
    postError(THROWN);
    vi.advanceTimersByTime(2000);
    postTimeline(ANNOUNCES);
    vi.advanceTimersByTime(LIMIT);
    expect(events).toEqual(["ready"]);
  });

  it("fails that film at the load limit when the runtime it asks again never answers", () => {
    const { player, events, postStatic, postError, postTimeline } = framedPlayer(true, false);
    player.setAttribute("src-carries-runtime", "");
    player.setAttribute("src", FILM);
    postStatic();
    postError(THROWN);
    postTimeline(ANNOUNCES);
    vi.advanceTimersByTime(LIMIT / 2);
    player._onIframeLoad();
    vi.advanceTimersByTime(LIMIT / 2 + 200);
    expect(events).toEqual(["ready", `error ${THROWN}`]);
  });

  // fails without the fix: the error held for the load was raised at the player's own limit.
  it("leaves a page that never finishes loading to a host that owns the deadline", () => {
    const { player, events, postStatic, postError } = framedPlayer(true, false);
    player.setAttribute("no-load-timeout", "");
    player.probe.markNavigation();
    postStatic();
    postError(THROWN);
    vi.advanceTimersByTime(LIMIT * 2);
    expect(events).toEqual(["ready"]); // received ["ready", "error ..."]
    player._onIframeLoad();
    vi.advanceTimersByTime(200);
    expect(events).toEqual(["ready", `error ${THROWN}`]);
  });

  // fails without the fix: the host's deadline was met by the load, so nothing ever raised the held error.
  it.each(["before", "after"])(
    "fails a host-timed film broken %s its slow load when the runtime asked again never answers",
    (when) => {
      const { player, events, postStatic, postError, postTimeline } = framedPlayer(true, false);
      for (const name of ["no-load-timeout", "src-carries-runtime"]) player.setAttribute(name, "");
      player.setAttribute("src", FILM);
      postStatic();
      postTimeline(ANNOUNCES);
      if (when === "before") postError(THROWN);
      vi.advanceTimersByTime(LIMIT * 2);
      player._onIframeLoad();
      if (when === "after") postError(THROWN);
      vi.advanceTimersByTime(LIMIT - 200);
      expect(events).toEqual(["ready"]); // the answer still has time
      vi.advanceTimersByTime(400);
      expect(events).toEqual(["ready", `error ${THROWN}`]);
    },
  );

  it("fails that film too when the host gives the deadline back before the load", () => {
    const { player, events, postStatic, postError, postTimeline } = framedPlayer(true, false);
    for (const name of ["no-load-timeout", "src-carries-runtime"]) player.setAttribute(name, "");
    player.setAttribute("src", FILM);
    postStatic();
    postTimeline(ANNOUNCES);
    postError(THROWN);
    player.removeAttribute("no-load-timeout");
    player._onIframeLoad();
    vi.advanceTimersByTime(LIMIT + 200);
    expect(events).toEqual(["ready", `error ${THROWN}`]);
  });

  it("keeps a host-timed film whose runtime answers after a slow load", () => {
    const { player, events, postStatic, postError, postTimeline } = framedPlayer(true, false);
    for (const name of ["no-load-timeout", "src-carries-runtime"]) player.setAttribute(name, "");
    player.setAttribute("src", FILM);
    postStatic();
    postTimeline(ANNOUNCES);
    postError(THROWN);
    vi.advanceTimersByTime(LIMIT * 2);
    player._onIframeLoad();
    vi.advanceTimersByTime(2000);
    postTimeline(ANNOUNCES);
    vi.advanceTimersByTime(LIMIT * 2);
    expect(events).toEqual(["ready"]);
  });

  it("gives a host-timed film's runtime the whole limit again when the page loads again", () => {
    const { player, events, postStatic, postError } = framedPlayer(true, false);
    player.setAttribute("no-load-timeout", "");
    player.probe.markNavigation();
    postStatic();
    postError(THROWN);
    player.probe.loadedBeforeRuntime(true);
    vi.advanceTimersByTime(LIMIT / 2);
    player.probe.loadedBeforeRuntime(true);
    vi.advanceTimersByTime(LIMIT - 200);
    expect(events).toEqual(["ready"]);
    vi.advanceTimersByTime(400);
    expect(events).toEqual(["ready", `error ${THROWN}`]);
  });

  it("ignores an error once its runtime has reported, as an unsealed player does", () => {
    const { events, postStatic, postError, postTimeline } = framedPlayer();
    postStatic();
    postTimeline();
    postError(THROWN);
    expect(events).toEqual(["ready"]);
  });

  it.each([
    ["a duration that is not a number", { durationSeconds: Number.NaN }],
    ["an infinite duration", { durationSeconds: Number.POSITIVE_INFINITY }],
    ["a zero duration", { durationSeconds: 0 }],
    ["a negative duration", { durationSeconds: -4 }],
    ["a duration past the bound", { durationSeconds: 1e9 }],
    ["a duration sent as text", { durationSeconds: "4" }],
    ["a width that is not a whole positive number", { width: 0.5 }],
    ["a height past the bound", { height: 1e7 }],
  ])("ignores a static read with %s", (_name, over) => {
    const { player, events, postStatic } = framedPlayer();
    postStatic(over);
    vi.advanceTimersByTime(LIMIT);
    expect(events).toEqual([`error ${timelineNotFound(LIMIT)}`]);
    expect(player.ready).toBe(false);
  });

  it("ignores a static read posted by any window but its own frame", () => {
    const { player, events, postStatic } = framedPlayer();
    postStatic({}, window);
    vi.advanceTimersByTime(LIMIT);
    expect(events).toEqual([`error ${timelineNotFound(LIMIT)}`]);
    expect(player.ready).toBe(false);
  });

  it("a frame whose document the player reads keeps its own probe and ignores the post", () => {
    const { player, events, postStatic } = framedPlayer(false);
    postStatic();
    expect(events).toEqual([]);
    expect(player.ready).toBe(false);
  });
});
