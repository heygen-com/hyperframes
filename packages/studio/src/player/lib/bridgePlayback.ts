// Playback of a frame Studio cannot script: control-bridge commands, with time and duration mirrored
// from the runtime's `state` and `timeline` posts. Player registers each frame before it loads,
// because a runtime posts its first `timeline` while it boots.
import type { PlaybackAdapter } from "./playbackTypes";
import { inspectStudioRuntimeMessage, postRuntimeControlMessage } from "./runtimeProtocol";
import { previewFrameOpaque } from "./previewChannel";
import {
  refusedPreviewStatus,
  STUDIO_PREVIEW_ERROR_MESSAGE,
} from "@hyperframes/core/studio-preview-mark";

interface PlaybackMirror {
  iframe: HTMLIFrameElement;
  adapter: PlaybackAdapter | null;
  time: number;
  duration: number;
  playing: boolean;
  /** A seek the runtime has not confirmed yet, and until when to wait for it. */
  seekTo: number | null;
  seekUntil: number;
  /** The composition's declared size from the runtime's `stage-size` post. */
  stageSize: { width: number; height: number } | null;
  /** The paused time the runtime last said it shows. */
  shown: number | null;
  playSeq: number;
  stopping: boolean;
  timelinePosted: boolean;
  loaded: boolean;
  furthestStep: number;
  firstErrorFrom: PreviewErrorOrigin | null;
  refused: PreviewRefusal | null;
}

export interface PreviewRefusal {
  message: string;
  retryAfterS: number | undefined;
}

// The words Studio reads from the flags of a page it can open (`shadowPagePhase`); "player" ends start-up.
const PAGE_STEPS = ["scripts-waiting", "no-player", "startup-error", "player"] as const;
const ERROR_ORIGINS = ["runtime", "project", "studio", "unknown"] as const;
export type PreviewErrorOrigin = (typeof ERROR_ORIGINS)[number];

export function previewErrorOrigin(named: unknown): PreviewErrorOrigin | null {
  return ERROR_ORIGINS.find((origin) => origin === named) ?? null;
}

const SEEK_CONFIRM_MS = 500;
// A post without fps metadata is matched within half a frame of the lowest frame rate a film may use.
const LOWEST_FPS = 1;

/** Keyed by the frame's window, which a frame keeps across its loads. */
const mirrors = new WeakMap<object, PlaybackMirror>();

function mirrorOf(iframe: HTMLIFrameElement): PlaybackMirror | null {
  const frame = iframe.contentWindow;
  if (!frame) return null;
  let mirror = mirrors.get(frame);
  if (!mirror) {
    mirror = {
      iframe,
      adapter: null,
      time: 0,
      duration: 0,
      playing: false,
      seekTo: null,
      seekUntil: 0,
      stageSize: null,
      shown: null,
      playSeq: 0,
      stopping: false,
      timelinePosted: false,
      loaded: false,
      furthestStep: -1,
      firstErrorFrom: null,
      refused: null,
    };
    mirrors.set(frame, mirror);
  }
  mirror.iframe = iframe;
  return mirror;
}

/** Starts mirroring a preview frame Studio built; call it before the frame loads. */
export function watchPreviewFrame(iframe: HTMLIFrameElement): void {
  const mirror = mirrorOf(iframe);
  if (mirror) mirror.refused = null;
  if (mirror) iframe.addEventListener("load", () => void (mirror.loaded = true), { once: true });
}

/** The composition size a registered frame's runtime last posted. */
export function previewStageSize(
  iframe: HTMLIFrameElement,
): { width: number; height: number } | null {
  const frame = iframe.contentWindow;
  return (frame && mirrors.get(frame)?.stageSize) ?? null;
}

/** Null once its player is up. */
export function previewPageStep(
  iframe: HTMLIFrameElement,
): Exclude<(typeof PAGE_STEPS)[number], "player"> | "runtime-not-run" | "page-loading" | null {
  const frame = iframe.contentWindow;
  const mirror = frame ? mirrors.get(frame) : undefined;
  if (!mirror || mirror.furthestStep < 0)
    return mirror?.loaded ? "runtime-not-run" : "page-loading";
  const step = PAGE_STEPS[mirror.furthestStep]!;
  return step === "player" ? null : step;
}

const refusedListeners = new Set<(iframe: HTMLIFrameElement, refusal: PreviewRefusal) => void>();

export function previewRefusalFrom(iframe: HTMLIFrameElement): PreviewRefusal | null {
  const frame = iframe.contentWindow;
  return (frame && mirrors.get(frame)?.refused) ?? null;
}

export function onFrameRefused(
  listener: (iframe: HTMLIFrameElement, refusal: PreviewRefusal) => void,
): () => void {
  refusedListeners.add(listener);
  return () => void refusedListeners.delete(listener);
}

function mirrorRefusal(mirror: PlaybackMirror, message: Record<string, unknown>) {
  const text = message.message;
  if (typeof text !== "string" || refusedPreviewStatus(text) === null) return;
  const after = message.retryAfter;
  const retryAfterS =
    typeof after === "number" && Number.isFinite(after) && after >= 0 ? after : undefined;
  mirror.refused = { message: text, retryAfterS };
  for (const listener of refusedListeners) listener(mirror.iframe, mirror.refused);
}

export function previewFirstErrorFrom(iframe: HTMLIFrameElement): PreviewErrorOrigin | null {
  const frame = iframe.contentWindow;
  return (frame && mirrors.get(frame)?.firstErrorFrom) ?? null;
}

function reachStep(mirror: PlaybackMirror, step: (typeof PAGE_STEPS)[number]) {
  mirror.furthestStep = Math.max(mirror.furthestStep, PAGE_STEPS.indexOf(step));
}

/** The runtime answered with its timeline but never a size: its root measures 0x0 or isn't laid out. */
export function previewRootHasNoSize(iframe: HTMLIFrameElement): boolean {
  const frame = iframe.contentWindow;
  const mirror = frame ? mirrors.get(frame) : undefined;
  return !!mirror?.timelinePosted && !mirror.stageSize;
}

/** Resolves once the frame's runtime has posted its size, or after `maxMs` without one. */
export function whenPreviewStageSized(iframe: HTMLIFrameElement, maxMs: number): Promise<void> {
  const until = performance.now() + maxMs;
  return new Promise((resolve) => {
    const check = () => {
      if (previewStageSize(iframe) || performance.now() >= until) resolve();
      else requestAnimationFrame(check);
    };
    check();
  });
}

const OPAQUE_ORIGINS = ["null"];
const originCache = new WeakMap<
  HTMLIFrameElement,
  {
    sandbox: string | null;
    src: string | null;
    hasSrcdoc: boolean;
    opaque: boolean;
    origins: string[];
  }
>();

/** The origins a post from this frame can carry; a page its server sandboxed posts as `null` without the attribute. */
export function frameOrigins(iframe: HTMLIFrameElement): string[] {
  const sandboxAttr = iframe.getAttribute("sandbox");
  if (sandboxAttr !== null) {
    if (
      sandboxAttr === "allow-scripts" ||
      sandboxAttr === "" ||
      !sandboxAttr.toLowerCase().split(/\s+/).includes("allow-same-origin")
    ) {
      return OPAQUE_ORIGINS;
    }
  }
  const src = iframe.getAttribute("src");
  const hasSrcdoc = iframe.hasAttribute("srcdoc");
  const opaque = previewFrameOpaque(iframe);
  const cached = originCache.get(iframe);
  if (
    cached &&
    cached.sandbox === sandboxAttr &&
    cached.src === src &&
    cached.hasSrcdoc === hasSrcdoc &&
    cached.opaque === opaque
  ) {
    return cached.origins;
  }
  const loaded = loadedOrigins(iframe);
  const origins = opaque && !loaded.includes("null") ? [...loaded, "null"] : loaded;
  originCache.set(iframe, { sandbox: sandboxAttr, src, hasSrcdoc, opaque, origins });
  return origins;
}

function loadedOrigins(iframe: HTMLIFrameElement): string[] {
  const src = iframe.getAttribute("src");
  if (iframe.hasAttribute("srcdoc") || !src) return [window.location.origin];
  try {
    const url = new URL(src, window.location.href);
    if (url.protocol === "about:") return [window.location.origin];
    return [url.protocol === "data:" ? "null" : url.origin];
  } catch {
    return [];
  }
}

const finiteAtLeastZero = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const finitePositive = (value: unknown): value is number => finiteAtLeastZero(value) && value > 0;

/** The runtime lands a seek on the frame at or before it, so only that frame confirms it. */
function confirmsSeek(currentTime: number, seekTo: number, fps: number | null): boolean {
  if (fps === null) return Math.abs(currentTime - seekTo) <= 0.5 / LOWEST_FPS;
  return Math.abs(currentTime - Math.floor(seekTo * fps + 1e-9) / fps) < 0.5 / fps;
}

/** The runtime's playback post and its frame rate, or null for anything else. */
function runtimePost(
  data: unknown,
): { message: Record<string, unknown>; fps: number | null } | null {
  if (typeof data !== "object" || data === null) return null;
  const message = data as Record<string, unknown>;
  if (message.source !== "hf-preview") return null;
  const inspection = inspectStudioRuntimeMessage(message);
  if (inspection.status === "unsupported") return null;
  return { message, fps: inspection.status === "supported" ? inspection.fps : null };
}

function tellStopped(mirror: PlaybackMirror) {
  if (!mirror.stopping) return;
  mirror.stopping = false;
  for (const listener of stoppedListeners) listener(mirror.iframe);
}

const NO_PLAY_SINCE_LOAD = 0;

function fromAnEarlierPlay(mirror: PlaybackMirror, playSeq: unknown): boolean {
  return typeof playSeq === "number" && playSeq !== NO_PLAY_SINCE_LOAD && playSeq < mirror.playSeq;
}

function mirrorState(
  mirror: PlaybackMirror,
  currentTime: number,
  playing: boolean,
  fps: number | null,
  playSeq?: unknown,
) {
  if (fromAnEarlierPlay(mirror, playSeq)) return;
  // A state posted before the runtime handled our seek would put the playhead back.
  const { seekTo } = mirror;
  const waiting = seekTo !== null && performance.now() < mirror.seekUntil;
  if (waiting && !confirmsSeek(currentTime, seekTo, fps)) return;
  mirror.seekTo = null;
  mirror.time = currentTime;
  mirror.playing = playing;
  if (playing) return;
  tellStopped(mirror);
  if (mirror.shown === currentTime) return;
  mirror.shown = currentTime;
  for (const listener of shownListeners) listener(mirror.iframe);
}

const shownListeners = new Set<(iframe: HTMLIFrameElement) => void>();
const stoppedListeners = new Set<(iframe: HTMLIFrameElement) => void>();

export function onFrameStopped(listener: (iframe: HTMLIFrameElement) => void): () => void {
  stoppedListeners.add(listener);
  return () => void stoppedListeners.delete(listener);
}

/** Calls `listener` with a registered frame each time its runtime says it shows a new paused time: a seek applied. */
export function onFrameShowsTime(listener: (iframe: HTMLIFrameElement) => void): () => void {
  shownListeners.add(listener);
  return () => void shownListeners.delete(listener);
}

function mirrorPost(mirror: PlaybackMirror, message: Record<string, unknown>, fps: number | null) {
  if (message.type === "timeline" && finiteAtLeastZero(message.durationSeconds)) {
    mirror.duration = message.durationSeconds;
    mirror.timelinePosted = true;
  } else if (message.type === "state" && finiteAtLeastZero(message.currentTime)) {
    mirrorState(mirror, message.currentTime, message.isPlaying === true, fps, message.playSeq);
  } else if (message.type === "stage-size") {
    const measured = message.measuredSize as Record<string, unknown> | undefined;
    const { width, height } = measured ?? message;
    if (finitePositive(width) && finitePositive(height)) mirror.stageSize = { width, height };
  } else mirrorStartup(mirror, message);
}

function mirrorStartup(mirror: PlaybackMirror, message: Record<string, unknown>) {
  if (message.type === "page-step") reachStep(mirror, message.step as (typeof PAGE_STEPS)[number]);
  else if (message.type === "ready") reachStep(mirror, "player");
  else if (message.type === STUDIO_PREVIEW_ERROR_MESSAGE) {
    mirror.firstErrorFrom ??= previewErrorOrigin(message.origin);
    mirrorRefusal(mirror, message);
  }
}

function studioPreviewMirror(event: MessageEvent): PlaybackMirror | undefined {
  const mirror = event.source ? mirrors.get(event.source) : undefined;
  return mirror && frameOrigins(mirror.iframe).includes(event.origin) ? mirror : undefined;
}

/** Whether `event` came from a preview frame Studio built, a sealed one's opaque origin included. */
export const fromStudioPreview = (event: MessageEvent): boolean =>
  studioPreviewMirror(event) !== undefined;

function mirrorRuntimePlayback(event: MessageEvent): void {
  const mirror = studioPreviewMirror(event);
  if (!mirror) return;
  const post = runtimePost(event.data);
  if (post) mirrorPost(mirror, post.message, post.fps);
}

if (typeof window !== "undefined") window.addEventListener("message", mirrorRuntimePlayback);

export function bridgePlaybackAdapter(iframe: HTMLIFrameElement): PlaybackAdapter | null {
  const frame = iframe.contentWindow;
  const mirror = mirrorOf(iframe);
  if (!frame || !mirror) return null;
  if (mirror.adapter) return mirror.adapter;
  const send = (action: string, payload?: Record<string, unknown>) =>
    postRuntimeControlMessage(frame, action, payload);
  mirror.adapter = {
    play: () => {
      send("play", { playSeq: ++mirror.playSeq });
      Object.assign(mirror, { playing: true, stopping: false });
    },
    pause: () => {
      send("pause");
      Object.assign(mirror, { playing: false, stopping: mirror.stopping || mirror.playing });
    },
    seek: (time, options) => {
      const seekMode =
        options?.settled === false ? "drag" : options?.settled === true ? "commit" : undefined;
      send("seek", {
        timeSeconds: time,
        ...(seekMode ? { seekMode } : {}),
        ...(options?.keepPlaying === true ? { keepPlaying: true } : {}),
      });
      const seekUntil = performance.now() + SEEK_CONFIRM_MS;
      Object.assign(mirror, { time, seekTo: time, seekUntil, stopping: false });
    },
    getTime: () => mirror.time,
    getDuration: () => mirror.duration,
    isPlaying: () => mirror.playing,
  };
  return mirror.adapter;
}
