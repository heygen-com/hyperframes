import { PREVIEW_SEEK_HOLD_ATTR } from "../studioPreviewMark";
import { isUnplayable } from "./media";
import { browserReadyState, freezesIfSoughtBeforeFirstPicture, hasKeptSeek } from "./mediaClock";
import { currentSrcValue } from "./mediaSourceLookup";
import { runtimeLoad } from "./runtimeLoad";
import type { RuntimeMediaClip } from "./types";
import { isVideoElement } from "./domRealm";
import { wallClearTimeout, wallSetTimeout } from "./wallClock";
import { applyNativeVideoLook } from "./nativeVideoLook";
import {
  type BorrowPicture,
  hasDecodedVideoFrame,
  isHiddenFromPaint,
  nativeSnapshotStyle,
  captureNativeVideoFrame,
  type PreparedPausedVideoFrames,
  takeOutOfFlow,
  type ReleasePicture,
} from "./pausedVideoFrames";

function waitingForFirstPicture(el: HTMLMediaElement): boolean {
  return (
    hasKeptSeek(el) &&
    browserReadyState(el) === el.HAVE_METADATA &&
    el.networkState === el.NETWORK_IDLE &&
    el.paused &&
    !el.seeking &&
    !el.error &&
    el.isConnected
  );
}

export const HELD_VIDEO_ATTR = "data-hf-seek-video";
const SEEK_CAP_MS = 5000;
const DECODE_WAIT_CAP_MS = 250;
const EVENTS = [
  "loadedmetadata",
  "loadeddata",
  "canplay",
  "seeked",
  "seeking",
  "emptied",
  "suspend",
  "error",
] as const;

const HELD_VIDEO_RULES = `[${HELD_VIDEO_ATTR}] { position: absolute !important; top: 0 !important; left: 0 !important; visibility: hidden !important; }`;
const LAYER_OUTRANKING_THE_FILM_WHEN_FIRST = "hf-seek-hold";
const HELD_VIDEO_CSS = `@layer ${LAYER_OUTRANKING_THE_FILM_WHEN_FIRST} { ${HELD_VIDEO_RULES} } ${HELD_VIDEO_RULES}`;

function stopItsTransition(video: HTMLVideoElement): () => void {
  const { style } = video;
  const longhands = Array.from(style).filter((name) => name.startsWith("transition"));
  const names = style.getPropertyValue("transition") ? ["transition"] : longhands;
  const authored = names.map(
    (name) => [name, style.getPropertyValue(name), style.getPropertyPriority(name)] as const,
  );
  style.setProperty("transition", "none", "important");
  return () => {
    style.removeProperty("transition");
    for (const [name, value, priority] of authored) style.setProperty(name, value, priority);
  };
}

/** A still takes the video's layout slot; the video stays rendered: WebKit seeks far slower under display: none. */
type HeldFrame = {
  canvas: HTMLCanvasElement;
  showVideo: () => void;
  dropPicture: ReleasePicture;
};

function holdVideoFrame(video: HTMLVideoElement, borrow?: BorrowPicture): HeldFrame | undefined {
  const css = nativeSnapshotStyle(video);
  if (!css) return;
  const picture = borrow?.(video);
  if (picture === null) return;
  const canvas = picture ? picture.canvas : captureNativeVideoFrame(video);
  if (!canvas) return;
  for (const name of Array.from(css)) canvas.style.setProperty(name, css.getPropertyValue(name));
  applyNativeVideoLook(canvas, video, css.filter || "none");
  canvas.style.setProperty("animation", "none", "important");
  canvas.style.setProperty("transition", "none", "important");
  canvas.style.setProperty("pointer-events", "none", "important");
  canvas.setAttribute("data-layout-ignore", "");
  canvas.setAttribute("aria-hidden", "true");
  if (!picture) video.before(canvas);
  const giveTransitionBack = stopItsTransition(video);
  video.setAttribute(HELD_VIDEO_ATTR, "");
  return {
    canvas,
    showVideo: () => {
      video.removeAttribute(HELD_VIDEO_ATTR);
      void getComputedStyle(video).visibility;
      giveTransitionBack();
    },
    dropPicture: () => {
      if (picture) return picture.release();
      canvas.remove();
      canvas.width = canvas.height = 0;
    },
  };
}

let holdSheet: HTMLStyleElement | null = null;

function keepHoldSheetFirstInHead(): void {
  if (!holdSheet) {
    holdSheet = document.createElement("style");
    holdSheet.textContent = HELD_VIDEO_CSS;
  }
  if (document.head.firstElementChild !== holdSheet) document.head.prepend(holdSheet);
}

type ReleaseHold = (leaving?: (video: HTMLVideoElement) => boolean) => ReleasePicture[];

function holdVideoFrames(videos: HTMLVideoElement[], borrow?: BorrowPicture): ReleaseHold {
  const held = videos.flatMap((video) => {
    const frame = holdVideoFrame(video, borrow);
    return frame ? [{ video, ...frame }] : [];
  });
  if (held.length > 0) keepHoldSheetFirstInHead();
  document.documentElement.setAttribute(PREVIEW_SEEK_HOLD_ATTR, "");
  return (leaving) => {
    const left: ReleasePicture[] = [];
    takeOutOfFlow(held.filter(({ video }) => leaving?.(video)).map(({ canvas }) => canvas));
    for (const { video, showVideo, dropPicture } of held) {
      if (leaving?.(video)) left.push(dropPicture);
      else dropPicture();
      showVideo();
    }
    document.documentElement.removeAttribute(PREVIEW_SEEK_HOLD_ATTR);
    return left;
  };
}

type SeekHost = {
  clipsAt: (time: number) => RuntimeMediaClip[];
  pictureTimeAt: (clip: RuntimeMediaClip, time: number) => number;
  videosToHold: () => HTMLVideoElement[];
  borrowPicture?: BorrowPicture;
  scenesReadyAt: (time: number) => boolean;
  prepare: (clips: RuntimeMediaClip[], time: number) => void;
  commit: (time: number) => void;
  clearReveal?: (only?: (video: HTMLVideoElement) => boolean) => void;
  onReveal?: (videos: HTMLVideoElement[], left: ReleasePicture[]) => void;
  coversCuts?: () => boolean;
  copyLeaving?: (leaving: (video: HTMLVideoElement) => boolean) => ReleasePicture[];
  frames?: {
    available(): boolean;
    active?(): boolean;
    skipped?(el: HTMLMediaElement): boolean;
    hold?(videos: HTMLVideoElement[]): (() => void) | undefined;
    prepare(
      clips: RuntimeMediaClip[],
      time: number,
      signal: AbortSignal,
      settled?: boolean,
      seekMode?: "drag" | "commit",
    ): Promise<PreparedPausedVideoFrames | null>;
    suspend?(): Promise<void> | undefined;
    prepareNative(): void;
    clear(keep?: Set<HTMLVideoElement>): void;
  };
};

/** One preparation at a time; publish coherent progress and coalesce newer destinations. */
export function createPreviewSeek(host: SeekHost) {
  type SeekRequest = {
    time: number;
    native: boolean;
    settled: boolean;
    seekMode: "drag" | "commit";
    reloaded?: WeakMap<HTMLMediaElement, Set<string>>;
    deadline?: ReturnType<typeof wallSetTimeout>;
    cap?: ReturnType<typeof wallSetTimeout>;
    expire: () => void;
    noFramesFor?: number;
    decoderRelease?: Promise<void> | null;
    force: () => void;
    follow: () => void;
    done: Promise<void>;
    resolve: () => void;
  };
  let pending: SeekRequest | null = null;
  // Recovery keeps its listeners without blocking paused transport work.
  let recovery: SeekRequest | null = null;
  let releasePicture: ReleaseHold | null = null;
  const frameHolds: Array<() => void> = [];
  let stopWaiting = () => {};
  let runningClips: RuntimeMediaClip[] = [];
  let cancelWork = () => {};
  let committing = false;
  let committingSettled = false;
  let runId = 0;

  const needsPreparation = (native: boolean) => native || host.frames?.available();

  const structurallyReady = ({ el, ...clip }: RuntimeMediaClip, time: number) =>
    !el.isConnected ||
    (browserReadyState(el) >= 2 &&
      !el.seeking &&
      Math.abs(el.currentTime - host.pictureTimeAt({ el, ...clip }, time)) < 0.02);
  const nativeReady = (clip: RuntimeMediaClip, time: number, allowEmptyFrame = false) =>
    structurallyReady(clip, time) &&
    (allowEmptyFrame || !isVideoElement(clip.el) || hasDecodedVideoFrame(clip.el));
  const ready = (clips: RuntimeMediaClip[], time: number, allowEmptyFrame = false) =>
    host.scenesReadyAt(time) &&
    clips.every(
      (clip) =>
        isUnplayable(clip.el) ||
        host.frames?.skipped?.(clip.el) ||
        nativeReady(clip, time, allowEmptyFrame),
    );
  const hiddenVideosAt = (time: number): HTMLVideoElement[] =>
    host
      .clipsAt(time)
      .map(({ el }) => el)
      .filter((el): el is HTMLVideoElement => isVideoElement(el) && isHiddenFromPaint(el));
  const releaseAllButLeavingPictures = (time: number, cuts: boolean): ReleasePicture[] => {
    if (!cuts || !host.coversCuts?.()) return releaseHeldPicture();
    const shownNext = new Set<Element>(host.clipsAt(time).map(({ el }) => el));
    const leaving = (video: HTMLVideoElement) => !shownNext.has(video);
    const left = releaseHeldPicture(leaving);
    return left.length > 0 ? left : (host.copyLeaving?.(leaving) ?? []);
  };
  const commitAt = (
    time: number,
    frame: PreparedPausedVideoFrames | null,
    native: boolean,
    settled: boolean,
  ) => {
    const revealed = frame ? [] : hiddenVideosAt(time);
    host.clearReveal?.();
    frameHolds.length = 0;
    let left = releaseAllButLeavingPictures(time, revealed.length > 0);
    if (!frame) clearFrames(host.clipsAt(time), native, time);
    committing = true;
    committingSettled = settled;
    try {
      host.commit(time);
      frame?.refresh();
      if (revealed.length > 0) host.onReveal?.(revealed, left);
      left = [];
    } finally {
      committing = false;
      committingSettled = false;
      for (const releasePicture of left) releasePicture();
    }
  };

  const releaseHeldPicture = (leaving?: (video: HTMLVideoElement) => boolean) => {
    const left = releasePicture?.(leaving) ?? [];
    releasePicture = null;
    return left;
  };
  const clearFrames = (clips: RuntimeMediaClip[], native: boolean, time: number) =>
    host.frames?.clear(
      native
        ? new Set(
            clips.flatMap((clip) =>
              isVideoElement(clip.el) && !nativeReady(clip, time) ? [clip.el] : [],
            ),
          )
        : undefined,
    );

  const retireRequest = (request: SeekRequest | null) => {
    if (pending === request) pending = null;
    if (recovery === request) recovery = null;
    wallClearTimeout(request?.deadline);
  };
  const holdPicture = () => {
    const videos = host.videosToHold();
    const release = host.frames?.hold?.(videos);
    if (release) frameHolds.push(release);
    releasePicture ??= holdVideoFrames(videos, host.borrowPicture);
    host.clearReveal?.((video) => video.hasAttribute(HELD_VIDEO_ATTR));
  };
  const cancel = (keepPicture = false) => {
    const request = pending ?? recovery;
    retireRequest(request);
    runId++;
    stopWaiting();
    stopWaiting = () => {};
    cancelWork();
    cancelWork = () => {};
    if (!keepPicture) {
      releaseHeldPicture();
      for (const release of frameHolds.splice(0)) release();
    }
    request?.resolve();
  };

  const afterDecoderRelease = (request: SeekRequest, start: () => void) => {
    if (request.decoderRelease === undefined) {
      try {
        request.decoderRelease = host.frames?.suspend?.() ?? null;
      } catch {
        request.decoderRelease = null;
      }
    }
    if (request.decoderRelease) void request.decoderRelease.then(start, start);
    else start();
  };

  const run = () => {
    const request = pending ?? recovery;
    if (!request) return;
    cancelWork();
    const id = ++runId;
    const time = request.time;
    const clips = host.clipsAt(time);
    runningClips = clips;
    const selectionOf = (of: RuntimeMediaClip[]) =>
      of.map((clip) => ({ el: clip.el, time: host.pictureTimeAt(clip, time) }));
    let selection = selectionOf(clips);
    const controller = new AbortController();
    let frame: PreparedPausedVideoFrames | null = null;
    let preparing = true;
    let nativePhase = false;
    let finished = false;
    const live = () => (pending === request || recovery === request) && runId === id && !finished;
    cancelWork = () => {
      controller.abort();
      frame?.release();
    };

    const publish = () => commitAt(time, frame, request.native, request.settled);
    const selectionChanged = () => {
      const current = host.clipsAt(time);
      return (
        current.length !== selection.length ||
        current.some(
          (clip, index) =>
            clip.el !== selection[index]?.el ||
            Math.abs(host.pictureTimeAt(clip, time) - selection[index]!.time) > 1e-8,
        )
      );
    };
    const frameReadyToPublish = () => {
      if (!frame) return true;
      if (selectionChanged()) {
        stopWaiting();
        run();
        return false;
      }
      if (!frame.valid() || !frame.present()) {
        native();
        return false;
      }
      return true;
    };
    const finish = () => {
      if (!live() || !frameReadyToPublish()) return;
      finished = true;
      stopWaiting();
      stopWaiting = () => {};
      if (request.time !== time) {
        if (frame || ready(host.clipsAt(time), time)) {
          publish();
          if (pending !== request && recovery !== request) return;
          holdPicture();
        }
        run();
        return;
      }
      retireRequest(request);
      runId++;
      const cleanup = cancelWork;
      cancelWork = () => {};
      try {
        publish();
      } finally {
        cleanup();
        request.resolve();
      }
    };
    request.force = () => {
      if (!live()) return;
      if (request.time === time) finish();
      else {
        stopWaiting();
        run();
        request.force();
      }
    };
    const wakeIdleVideos = (current: RuntimeMediaClip[]) => {
      for (const { el } of current) {
        if (!live()) return;
        if (!waitingForFirstPicture(el) || host.frames?.skipped?.(el)) continue;
        const source = currentSrcValue(el);
        const reloaded = (request.reloaded ??= new WeakMap());
        const sources = reloaded.get(el) ?? new Set<string>();
        if (sources.has(source)) continue;
        sources.add(source);
        reloaded.set(el, sources);
        runtimeLoad(el);
      }
    };
    let decodeBypassed = false;
    let decodeCap: ReturnType<typeof wallSetTimeout> | undefined;
    let decodeRaf: number | undefined;
    const stopDecodeWait = () => {
      wallClearTimeout(decodeCap);
      decodeCap = undefined;
      if (decodeRaf !== undefined) {
        cancelAnimationFrame(decodeRaf);
        decodeRaf = undefined;
      }
    };
    const scheduleDecodeCheck = () => {
      decodeCap ??= wallSetTimeout(() => {
        decodeCap = undefined;
        if (!live() || !ready(host.clipsAt(time), time, true)) return;
        decodeBypassed = true;
        check();
      }, DECODE_WAIT_CAP_MS);
      decodeRaf ??= requestAnimationFrame(() => {
        decodeRaf = undefined;
        check();
      });
    };
    const syncDecodeWait = (current: RuntimeMediaClip[]) => {
      if (decodeBypassed) return;
      if (ready(current, time, true)) scheduleDecodeCheck();
      else stopDecodeWait();
    };
    const check = () => {
      if (preparing || !live()) return;
      if (frame) {
        if (host.scenesReadyAt(time)) finish();
        return;
      }
      const current = host.clipsAt(time);
      if (ready(current, time, decodeBypassed)) return finish();
      syncDecodeWait(current);
      wakeIdleVideos(current);
    };
    const retryPendingSeek = (clip: RuntimeMediaClip) => {
      const { el } = clip;
      if (!el.seeking || !freezesIfSoughtBeforeFirstPicture(el)) return;
      const landed = () => {
        if (el.seeking) return;
        el.removeEventListener("seeked", landed);
        if (!nativeReady(clip, time)) metadata();
      };
      el.addEventListener("seeked", landed);
      listeners.push(() => el.removeEventListener("seeked", landed));
    };
    const sameVideos = (current: RuntimeMediaClip[]) =>
      current.length === selection.length &&
      current.every(({ el }, index) => el === selection[index]?.el);
    const restartWithinLimit = () => {
      const { cap } = request;
      request.cap = undefined;
      stopWaiting();
      request.cap = cap;
      run();
    };
    const startCap = () => {
      request.cap ??= wallSetTimeout(() => request.expire(), SEEK_CAP_MS);
    };
    const native = () => {
      if (!live() || nativePhase) return;
      if (!sameVideos(host.clipsAt(time))) return restartWithinLimit();
      nativePhase = true;
      controller.abort();
      frame?.release();
      frame = null;
      host.frames?.prepareNative();
      if (!live()) return;
      const current = host.clipsAt(time);
      current.forEach(retryPendingSeek);
      host.prepare(current, time);
      preparing = false;
      check();
      if (live()) startCap();
    };
    const withoutFrames = () => {
      if (live() && sameVideos(host.clipsAt(time))) request.noFramesFor = time;
      native();
    };
    const metadata = () => {
      if (!live()) return;
      if (!nativePhase) {
        check();
        return;
      }
      preparing = true;
      host.prepare(host.clipsAt(time), time);
      preparing = false;
      check();
    };
    request.follow = () => {
      if (!live() || !nativePhase || !selectionChanged()) return;
      const current = host.clipsAt(time);
      if (!sameVideos(current)) return restartWithinLimit();
      selection = selectionOf(current);
      current.forEach(retryPendingSeek);
      metadata();
    };
    const listeners = clips.map(({ el }) => {
      for (const type of EVENTS)
        el.addEventListener(type, type === "loadedmetadata" ? metadata : check, type === "error");
      return () => {
        for (const type of EVENTS)
          el.removeEventListener(
            type,
            type === "loadedmetadata" ? metadata : check,
            type === "error",
          );
      };
    });
    request.expire = () => {
      request.cap = undefined;
      if (!live()) return;
      if (request.native) check();
      else if (!nativePhase && !frame) {
        request.noFramesFor = time;
        native();
      } else if (host.frames?.active?.()) {
        pending = null;
        recovery = request;
        request.resolve();
      } else finish();
    };
    startCap();
    stopWaiting = () => {
      wallClearTimeout(request.cap);
      request.cap = undefined;
      stopDecodeWait();
      for (const remove of listeners) remove();
    };
    if (request.native) afterDecoderRelease(request, native);
    else if (
      recovery !== request &&
      request.noFramesFor !== time &&
      host.frames &&
      needsPreparation(request.native)
    ) {
      void host.frames
        .prepare(clips, time, controller.signal, request.settled, request.seekMode)
        .then((decoded) => {
          if (!live() || controller.signal.aborted) {
            decoded?.release();
            return;
          }
          if (!decoded) return withoutFrames();
          frame = decoded;
          preparing = false;
          check();
        })
        .catch(withoutFrames);
    } else native();
  };

  const retarget = (time: number) => {
    const request = pending!;
    request.time = time;
    const clips = host.clipsAt(time);
    if (
      clips.length !== runningClips.length ||
      clips.some((clip, index) => clip.el !== runningClips[index]?.el)
    ) {
      stopWaiting();
      run();
    }
    return request.done;
  };
  const matchesPending = (native: boolean, settled: boolean, seekMode: "drag" | "commit") =>
    pending !== null &&
    pending.native === native &&
    pending.settled === settled &&
    pending.seekMode === seekMode;
  const seek = (
    time: number,
    native = false,
    settled = false,
    seekMode: "drag" | "commit" = "commit",
  ): Promise<void> | void => {
    if (recovery || (pending && !matchesPending(native, settled, seekMode))) cancel(true);
    if (pending) return retarget(time);
    if (!needsPreparation(native) && ready(host.clipsAt(time), time)) {
      commitAt(time, null, native, settled);
      return;
    }
    let resolve = () => {};
    const done = new Promise<void>((settle) => {
      resolve = settle;
    });
    const request = {
      time,
      native,
      settled,
      seekMode,
      done,
      resolve,
      force: () => {},
      expire: () => {},
      follow: () => {},
    };
    pending = request;
    // Refreshing a run must not restart the wall-clock budget for Play.
    if (native) pending.deadline = wallSetTimeout(() => request.force(), SEEK_CAP_MS * 2);
    holdPicture();
    run();
    return done;
  };
  return {
    get committing() {
      return committing;
    },
    get refining() {
      return committingSettled;
    },
    get time() {
      return pending?.time;
    },
    get targetTime() {
      return (pending ?? recovery)?.time;
    },
    ownsRecovery(el: HTMLMediaElement) {
      return recovery !== null && runningClips.some((clip) => clip.el === el);
    },
    seek,
    refine(time: number) {
      return seek(time, false, true);
    },
    refresh() {
      const request = pending ?? recovery;
      if (request) {
        request.noFramesFor = undefined;
        stopWaiting();
        run();
      }
    },
    followClips() {
      (pending ?? recovery)?.follow();
    },
    handoff(time: number) {
      cancel(true);
      host.frames?.prepareNative();
      return seek(time, true);
    },
    cancel,
  };
}
