import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mediaSourceTimeAt } from "./media";
import {
  audibleHere,
  type AudioGraphOf,
  type HeldReason,
  noteCopyEnd,
  noteCopyStarted,
  noteTroubleTick,
  PREVIEW_TROUBLE,
  previewTrouble,
  resetPreviewTrouble,
  watchMediaErrors,
} from "./previewTrouble";
import type { RuntimeMediaClip } from "./types";

vi.mock("./bridge", () => ({ postRuntimeMessage: vi.fn() }));

type Facts = { paused: boolean; currentTime: number; readyState: number; seeking: boolean };

function clip(tag: "video" | "audio", src: string, over: Partial<RuntimeMediaClip> = {}) {
  const el = document.createElement(tag);
  el.setAttribute("src", src);
  const facts: Facts = { paused: false, currentTime: 0, readyState: 4, seeking: false };
  for (const key of ["paused", "currentTime", "readyState", "seeking"] as const)
    Object.defineProperty(el, key, { get: () => facts[key], configurable: true });
  const made: RuntimeMediaClip = {
    el,
    start: 0,
    mediaStart: 0,
    duration: 10,
    end: 10,
    volume: null,
    playbackRate: 1,
    loop: false,
    sourceDuration: 10,
    ...over,
  };
  return { clip: made, el, facts };
}

const MB = 1024 * 1024;
type Made = ReturnType<typeof clip>;

/** Plays from `from` for `ms` in 50 ms ticks; the film moves unless `stuck`, and each video follows its clip. */
function play(
  clips: Made[],
  from: number,
  ms: number,
  opt: {
    held?: (el: HTMLMediaElement) => HeldReason;
    stuck?: boolean;
    waitingOn?: HTMLMediaElement;
    elsewhere?: (el: HTMLMediaElement) => boolean;
    graph?: (el: HTMLMediaElement) => AudioGraphOf | null;
    local?: boolean;
    startMs?: number;
    driftBy?: number;
  } = {},
) {
  for (let at = 0; at <= ms; at += 50) {
    wallNow = at;
    const t = opt.stuck ? from : from + at / 1000;
    for (const made of clips)
      made.facts.currentTime = mediaSourceTimeAt(made.clip, t) + (opt.driftBy ?? 0);
    noteTroubleTick({
      nowMs: (opt.startMs ?? 1_000_000) + at,
      filmTime: t,
      playing: true,
      clips: clips.map((made) => made.clip),
      waitingOn: opt.waitingOn,
      heldReason: opt.held ?? (() => null),
      soundElsewhere: opt.elsewhere ?? (() => false),
      audioGraph: opt.graph ?? (() => null),
      localSound: () => opt.local ?? true,
    });
  }
}

let wallNow = 0;
function wrapHidden(el: HTMLElement): void {
  const track = document.createElement("div");
  track.setAttribute("data-hidden", "");
  track.append(el);
}
/** An audio graph whose clock follows the ticks unless `frozen`. */
function graphOf(
  state: string,
  { routed = true, frozen = false, buffered = false } = {},
): () => AudioGraphOf {
  const context = {
    state,
    sampleRate: 48000,
    get currentTime() {
      return frozen ? 0 : wallNow / 1000;
    },
  } as unknown as BaseAudioContext;
  return () => ({ context, routed, buffered });
}

beforeEach(() => {
  resetPreviewTrouble();
  window.__HF_MEDIA_SOURCE_FACTS__ = {
    "/talk.mp4": {
      width: 1920,
      height: 1080,
      bitDepth: 8,
      bitrate: 1,
      hasAudio: true,
      bytes: 2_000 * MB,
    },
    "/broll.mp4": {
      width: 3840,
      height: 2160,
      bitDepth: 8,
      bitrate: 1,
      hasAudio: false,
      bytes: 50 * MB,
    },
  };
});
afterEach(() => {
  delete window.__HF_MEDIA_SOURCE_FACTS__;
});

describe("preview trouble", () => {
  it("counts nothing while every clip plays its file in step", () => {
    play([clip("video", "/talk.mp4"), clip("audio", "/music.mp3")], 0, 3000);
    expect(previewTrouble()).toMatchObject({
      blankMs: 0,
      silentMs: 0,
      stuckEpisodes: 0,
      driftEpisodes: 0,
    });
  });

  it("counts a video held with no file as blank, and silent only when its file has sound", () => {
    const talk = clip("video", "/talk.mp4");
    const broll = clip("video", "/broll.mp4");
    play([talk, broll], 0, 1000, { held: () => "copy" });
    const trouble = previewTrouble();
    expect([trouble.blankClips, trouble.blankMs]).toEqual([2, 2000]);
    expect([trouble.silentClips, trouble.silentMs]).toEqual([1, 1000]);
  });

  it("counts a paused clip with sound as silent unless WebAudio or a parent plays it, and never one muted by its film", () => {
    const music = clip("audio", "/music.mp3");
    music.facts.paused = true;
    play([music], 0, 1000, { elsewhere: () => true });
    expect(previewTrouble().silentMs).toBe(0);
    play([music], 2, 1000);
    expect(previewTrouble().silentMs).toBe(1000);
    resetPreviewTrouble();
    music.el.defaultMuted = true;
    play([music], 0, 1000);
    expect(previewTrouble().silentMs).toBe(0);
  });

  it.each([
    ["muted", { bridgeMuted: true }, false],
    ["with its output muted", { mediaOutputMuted: true }, false],
    ["at volume 0", { bridgeVolume: 0 }, false],
  ])("means nothing to be heard here while the preview is %s", (_, over) => {
    const preview = { bridgeMuted: false, mediaOutputMuted: false, bridgeVolume: 1, ...over };
    expect(audibleHere(preview, false)).toBe(false);
  });

  it("means audio to be heard here unless a parent plays it", () => {
    const preview = { bridgeMuted: false, mediaOutputMuted: false, bridgeVolume: 0.2 };
    expect([audibleHere(preview, false), audibleHere(preview, true)]).toEqual([true, false]);
  });

  it("notes no sample rate for a graph that carried nothing", () => {
    play([clip("audio", "/music.mp3")], 0, 1000, { graph: graphOf("running", { routed: false }) });
    const trouble = previewTrouble();
    expect([trouble.unheardOn?.unrouted, trouble.audioRate]).toEqual([1000, undefined]);
  });

  it("counts nothing while a routed clip plays through a running graph, and notes the graph's rate", () => {
    expect(previewTrouble().audioRate).toBeUndefined();
    play([clip("audio", "/music.mp3")], 0, 1000, { graph: graphOf("running") });
    const trouble = previewTrouble();
    expect(Object.values(trouble.unheardOn)).toEqual([0, 0, 0, 0, 0]);
    expect(trouble.audioRate).toBe(48000);
  });

  it.each(["suspended", "interrupted", "closed"] as const)(
    "counts a routed clip as unheard while its graph is %s, once the gap outlasts a normal start",
    (state) => {
      const music = clip("audio", "/music.mp3");
      play([music], 0, 300, { graph: graphOf(state) });
      expect(previewTrouble().unheardOn[state]).toBe(0);
      resetPreviewTrouble();
      play([music], 0, 1000, { graph: graphOf(state) });
      expect(previewTrouble().unheardOn[state]).toBe(1000);
    },
  );

  it("starts the stopped-clock reading over after the graph stops running", () => {
    const [frozen, suspended] = [graphOf("running", { frozen: true })(), graphOf("suspended")()];
    const graph = () => (wallNow >= 250 && wallNow <= 300 ? suspended : frozen);
    play([clip("audio", "/music.mp3")], 0, 1350, { graph });
    expect(previewTrouble().unheardOn).toMatchObject({ suspended: 0, stalled: 750 });
  });

  it("never counts a stopped clock across a hole in the samples", () => {
    const music = clip("audio", "/music.mp3");
    const frozen = graphOf("running", { frozen: true });
    play([music], 0, 300, { graph: frozen, startMs: 1_000_000 });
    play([music], 5.3, 600, { graph: frozen, startMs: 1_005_300 });
    expect(previewTrouble().unheardOn.stalled).toBe(0);
  });

  it("counts a running graph whose clock stopped as stalled", () => {
    play([clip("audio", "/music.mp3")], 0, 1000, { graph: graphOf("running", { frozen: true }) });
    expect(previewTrouble().unheardOn.stalled).toBe(750);
  });

  it("counts a playing clip the graph captured but no longer routes as unrouted, and a paused one as nothing", () => {
    const music = clip("audio", "/music.mp3");
    play([music], 0, 1000, { graph: graphOf("running", { routed: false }) });
    expect(previewTrouble().unheardOn.unrouted).toBe(1000);
    resetPreviewTrouble();
    music.facts.paused = true;
    play([music], 0, 1000, {
      graph: graphOf("running", { routed: false }),
      elsewhere: () => true,
      startMs: 2_000_000,
    });
    expect(previewTrouble().unheardOn.unrouted).toBe(0);
  });

  it("splits a gap's time between the causes as they happen", () => {
    const [suspended, unrouted] = [graphOf("suspended")(), graphOf("running", { routed: false })()];
    play([clip("audio", "/music.mp3")], 0, 1000, {
      graph: () => (wallNow < 500 ? suspended : unrouted),
    });
    expect(previewTrouble().unheardOn).toMatchObject({ suspended: 450, unrouted: 550 });
  });

  it("starts a gap over after a pause or after its clip left its window, so short gaps never add up", () => {
    const music = clip("audio", "/music.mp3");
    const suspended = graphOf("suspended");
    play([music], 0, 300, { graph: suspended, startMs: 1_000_000 });
    noteTroubleTick({
      nowMs: 1_000_350,
      filmTime: 0.35,
      playing: false,
      clips: [music.clip],
      waitingOn: undefined,
      heldReason: () => null,
      soundElsewhere: () => false,
      audioGraph: suspended,
      localSound: () => true,
    });
    play([music], 0.4, 300, { graph: suspended, startMs: 1_000_400 });
    play([music], 20, 50, { graph: suspended, startMs: 1_000_750 });
    play([music], 0.85, 300, { graph: suspended, startMs: 1_000_850 });
    expect(previewTrouble().unheardOn.suspended).toBe(0);
  });

  it("ends a gap when its clip drops out of the tick's list, as a short seek away and back does", () => {
    const music = clip("audio", "/music.mp3");
    const suspended = graphOf("suspended");
    play([music], 0, 300, { graph: suspended, startMs: 1_000_000 });
    play([], 20, 50, { graph: suspended, startMs: 1_000_350 });
    play([music], 0.45, 300, { graph: suspended, startMs: 1_000_450 });
    expect(previewTrouble().unheardOn.suspended).toBe(0);
  });

  it("counts a paused element only when a decoded buffer plays in its place", () => {
    const music = clip("audio", "/music.mp3");
    music.facts.paused = true;
    play([music], 0, 1000, { graph: graphOf("suspended"), elsewhere: () => true });
    expect(previewTrouble().unheardOn.suspended).toBe(0);
    play([music], 0, 1000, {
      graph: graphOf("suspended", { buffered: true }),
      elsewhere: () => true,
      startMs: 2_000_000,
    });
    expect(previewTrouble().unheardOn.suspended).toBe(1000);
  });

  it("ends a gap across a hole in the samples, counting nothing over it", () => {
    const music = clip("audio", "/music.mp3");
    const suspended = graphOf("suspended");
    play([music], 0, 300, { graph: suspended, startMs: 1_000_000 });
    play([music], 5.3, 300, { graph: suspended, startMs: 1_005_300 });
    expect(previewTrouble().unheardOn.suspended).toBe(0);
  });

  it.each([
    ["at volume 0", (el: HTMLElement) => el.setAttribute("data-volume", "0")],
    ["on a hidden track", (el: HTMLElement) => wrapHidden(el)],
    ["in a muted group", (el: HTMLElement) => el.setAttribute("data-audio-group", "muted-bus")],
    ["in a group faded to 0", (el: HTMLElement) => el.setAttribute("data-audio-group", "zero-bus")],
  ])("counts nothing unheard for a clip the film keeps silent %s", (_, silence) => {
    const bus = document.createElement("hf-audio-group");
    bus.id = "muted-bus";
    bus.setAttribute("data-hidden", "");
    const zero = document.createElement("hf-audio-group");
    zero.id = "zero-bus";
    zero.setAttribute("data-volume", "0");
    document.body.append(bus, zero);
    const music = clip("audio", "/music.mp3");
    silence(music.el);
    play([music], 0, 1000, { graph: graphOf("suspended") });
    bus.remove();
    zero.remove();
    expect(previewTrouble().unheardOn.suspended).toBe(0);
  });

  it("counts nothing unheard while the runtime means a clip to be quiet here, but does for one a decoded buffer plays", () => {
    const music = clip("audio", "/music.mp3");
    play([music], 0, 1000, { graph: graphOf("suspended"), local: false });
    expect(previewTrouble().unheardOn.suspended).toBe(0);
    music.el.muted = true;
    play([music], 0, 1000, { graph: graphOf("suspended"), startMs: 2_000_000 });
    expect(previewTrouble().unheardOn.suspended).toBe(1000);
  });

  it("counts nothing unheard for a clip that sounds on its own, is held, or has no sound", () => {
    const music = clip("audio", "/music.mp3");
    play([music], 0, 1000);
    play([music], 0, 1000, { graph: graphOf("suspended"), held: () => "copy" });
    play([clip("video", "/broll.mp4")], 0, 1000, { graph: graphOf("suspended") });
    expect(Object.values(previewTrouble().unheardOn)).toEqual([0, 0, 0, 0, 0]);
  });

  it("counts a clip outside its window as nothing", () => {
    play([clip("video", "/talk.mp4", { start: 20, end: 30 })], 0, 1000, { held: () => "copy" });
    expect(previewTrouble().blankMs).toBe(0);
  });

  it("counts the playhead standing still for 2 s as one stuck episode, with what playback waited on", () => {
    const talk = clip("video", "/talk.mp4");
    play([talk], 7, PREVIEW_TROUBLE.stuckAfterMs - 100, { stuck: true, waitingOn: talk.el });
    expect(previewTrouble().stuckEpisodes).toBe(0);
    resetPreviewTrouble();
    play([talk], 7, 3000, { stuck: true, waitingOn: talk.el, held: () => "copy" });
    const trouble = previewTrouble();
    expect([trouble.stuckEpisodes, trouble.stuckMs, trouble.stuckOn.copy]).toEqual([1, 3000, 1]);
    talk.facts.seeking = true;
    play([talk], 8, 500);
    play([talk], 9, 2500, { stuck: true, waitingOn: talk.el });
    expect(previewTrouble().stuckOn).toMatchObject({ copy: 1, seeking: 1 });
    play([talk], 9.5, 500);
    play([talk], 10, 2500, { stuck: true });
    expect(previewTrouble()).toMatchObject({ stuckEpisodes: 3, stuckOn: { other: 1 } });
  });

  it("counts a video's picture off the playhead by more than 0.25 s as one episode, with the largest gap", () => {
    const talk = clip("video", "/talk.mp4");
    play([talk], 0, 500, { driftBy: 0.2 });
    expect(previewTrouble().driftEpisodes).toBe(0);
    play([talk], 1, 500, { driftBy: 0.6 });
    play([talk], 2, 500, { driftBy: 0.9 });
    play([talk], 3, 500);
    play([talk], 4, 500, { driftBy: 0.4 });
    expect([previewTrouble().driftEpisodes, previewTrouble().driftMaxMs]).toEqual([2, 900]);
  });

  it("measures drift across either side of a native video loop", () => {
    const loop = clip("video", "/broll.mp4", { loop: true, start: 3, duration: 20, end: 23 });
    // The playhead and the element can cross the same boundary in either order.
    play([loop], 12.99, 0, { driftBy: -9.98 });
    play([loop], 13.01, 0, { driftBy: 9.98 });
    expect(previewTrouble()).toMatchObject({ driftEpisodes: 0, driftMaxMs: 0 });

    play([loop], 13.1, 0, { driftBy: 9.4 });
    expect(previewTrouble()).toMatchObject({ driftEpisodes: 1, driftMaxMs: 600 });
  });

  it("keeps the full offset when playback must seek past a trimmed loop head", () => {
    const loop = clip("video", "/broll.mp4", { loop: true, mediaStart: 2 });
    play([loop], 7.99, 0, { driftBy: -9.98 });
    expect(previewTrouble()).toMatchObject({ driftEpisodes: 1, driftMaxMs: 9980 });
  });

  it("counts lighter copies failed, given up, or ready after their clip passed, by their file's size", () => {
    const talk = clip("video", "/talk.mp4");
    const broll = clip("video", "/broll.mp4", { start: 0, end: 2 });
    play([talk, broll], 0, 100);
    noteCopyStarted(talk.el);
    noteCopyEnd(talk.el, "failed");
    noteCopyEnd(talk.el, "failed");
    noteCopyStarted(broll.el);
    play([talk, broll], 3, 100);
    noteCopyEnd(broll.el, "ready");
    const other = clip("video", "/talk.mp4");
    noteCopyEnd(other.el, "dropped");
    noteCopyStarted(other.el);
    noteCopyEnd(other.el, "dropped");
    const trouble = previewTrouble();
    expect(trouble.copiesFailed).toMatchObject({ to_4gb: 1 });
    expect(trouble.copiesLate).toMatchObject({ under_100mb: 1 });
    expect(trouble.copiesAbandoned).toMatchObject({ to_4gb: 1 });
  });

  it("counts a copy ready while its clip is still ahead as nothing", () => {
    const talk = clip("video", "/talk.mp4");
    play([talk], 0, 100);
    noteCopyStarted(talk.el);
    noteCopyEnd(talk.el, "ready");
    expect(Object.values(previewTrouble().copiesLate).reduce((a, b) => a + b, 0)).toBe(0);
  });

  it("counts media errors by their code", () => {
    const stop = watchMediaErrors(document);
    const talk = clip("video", "/talk.mp4");
    document.body.append(talk.el);
    Object.defineProperty(talk.el, "error", { get: () => ({ code: 3 }), configurable: true });
    talk.el.dispatchEvent(new Event("error"));
    stop();
    talk.el.dispatchEvent(new Event("error"));
    talk.el.remove();
    expect(previewTrouble().mediaErrors).toEqual({
      aborted: 0,
      network: 0,
      decode: 1,
      unsupported: 0,
    });
  });

  it("counts no time across a pause or a page that slept", () => {
    const talk = clip("video", "/talk.mp4");
    noteTroubleTick({
      nowMs: 0,
      filmTime: 0,
      playing: true,
      clips: [talk.clip],
      waitingOn: undefined,
      heldReason: () => "copy",
      soundElsewhere: () => false,
      audioGraph: () => null,
      localSound: () => true,
    });
    noteTroubleTick({
      nowMs: 60_000,
      filmTime: 1,
      playing: true,
      clips: [talk.clip],
      waitingOn: undefined,
      heldReason: () => "copy",
      soundElsewhere: () => false,
      audioGraph: () => null,
      localSound: () => true,
    });
    expect(previewTrouble().blankMs).toBe(PREVIEW_TROUBLE.maxStepMs);
  });
});
