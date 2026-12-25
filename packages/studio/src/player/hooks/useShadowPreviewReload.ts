// Loads a full-reload edit in a hidden shadow iframe and promotes it once painted,
// so the live iframe never shows a blank frame.

import { useCallback, useRef, useState } from "react";
import { useMountEffect } from "../../hooks/useMountEffect";
import {
  afterStudioManualEditGestures,
  isStudioManualEditGestureLiveIn,
  studioManualEditSavesIn,
} from "../../components/editor/manualEditGesture";
import {
  refusedPreviewStatus,
  STUDIO_PREVIEW_ERROR_KINDS,
} from "@hyperframes/core/studio-preview-mark";
import { gestureDocumentOf } from "../../components/editor/previewSelection";
import { logReload } from "../../utils/reloadDebug";
import { pageRetryAfterMs, refusedPageMessage } from "./refusedPreviewPage";
import { noteFrameAdded, pageGotTo, shadowPlayerReachable, waitsOnServer } from "./shadowPagePhase";
import {
  useTimelineSyncCallbacks,
  planShadowAlone,
  planShadowReload,
  planShadowPromotion,
  planShadowDiscard,
  type PreviewIframeSlot,
  type UseTimelineSyncCallbacksParams,
} from "./useTimelineSyncCallbacks";
import type { PlaybackAdapter } from "../lib/playbackTypes";
import { setPreviewReloading } from "../previewReloading";
import { previewFrameOpaque, restoreSeekPainted } from "../lib/previewChannel";
import { previewVideoStarts } from "./timelineSyncHydration";
import {
  onFrameRefused,
  previewErrorOrigin,
  previewFirstErrorFrom,
  type PreviewErrorOrigin,
} from "../lib/bridgePlayback";
import { studioFileRevision } from "../../utils/studioFileVersion";
import { previewLoadShows } from "../../utils/sealedPreviewLedger";
import { announcePreviewPromoted } from "../sceneSwap";
import { saveHold } from "../../utils/studioPendingEdits";
import { usePlayerStore } from "../store/playerStore";
import { READY_TIMEOUT_CAUSE, useShadowReloadRetry } from "./useShadowReloadRetry";
import { hostStepWithin } from "./hostStepWithin";
import {
  MORE_THAN_ONE_FRAME_SECONDS,
  nextCopyWait,
  settleCopyWait,
  startCopyWait,
  type CopyWait,
} from "./shadowCopyWait";
import { stageUnseen } from "./stageUnseen";
import { seenTimeout, setPreviewStageUnseen } from "../lib/seenTimeout";

// One wait budget for a shadow: the player's 8s asset cap plus its 0.42s loader fade
// leaves about 6.5s for the document load and runtime boot. Nothing shorter may fail the swap.
// Spent only while frames are drawn (readiness needs them); a hidden tab or stage, or covered Linux window, draws none.
export const SHADOW_READY_TIMEOUT_MS = 15_000;
// A busy machine can need more than one budget; the shadow keeps loading for this many before it is dropped.
export const SHADOW_READY_BUDGETS = 3;
const STILL_RELEASE_MAX_MS = 3_000;

type HeldStill = {
  release: () => void;
  time: number | null;
  playing: boolean;
  liveSlot: PreviewIframeSlot;
  liveIframe: HTMLIFrameElement;
};

function releaseAfterPaint(iframe: HTMLIFrameElement | null, release: () => void) {
  let done = false;
  const go = () => {
    if (done) return;
    done = true;
    release();
  };
  setTimeout(go, STILL_RELEASE_MAX_MS);
  void (restoreSeekPainted(iframe, SHADOW_READY_TIMEOUT_MS) ?? Promise.resolve()).then(() =>
    requestAnimationFrame(() => requestAnimationFrame(go)),
  );
}

function firstErrorFrom(iframe: HTMLIFrameElement | null): PreviewErrorOrigin | null {
  if (iframe && previewFrameOpaque(iframe)) return previewFirstErrorFrom(iframe);
  if (!iframe?.contentDocument) return null;
  const kinds = (iframe.contentWindow as Record<string, unknown> | null)?.[
    STUDIO_PREVIEW_ERROR_KINDS
  ];
  return previewErrorOrigin(
    Array.isArray(kinds) ? (kinds[0] as { origin?: unknown } | undefined)?.origin : null,
  );
}

function hyperframesPlayerOf(iframe: HTMLIFrameElement): Element | null {
  const root = iframe.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}

type UseShadowPreviewReloadParams = Omit<
  UseTimelineSyncCallbacksParams,
  | "probeIntervalRef"
  | "onAdapterReady"
  | "getAdapter"
  | "isCurrent"
  | "onLoadGiveUp"
  | "hostOwnsDeadline"
> & {
  getAdapter: (overrideIframe?: HTMLIFrameElement | null) => PlaybackAdapter | null;
  /** Runs right after a shadow becomes the live iframe (iframeRef already points at it). */
  onPromoted?: () => void;
  /** A shadow that never became ready was dropped. `errorFrom` says whose script threw first, if one did. */
  onReloadFailed?: (message: string, errorFrom: PreviewErrorOrigin | null) => void;
  /** Puts the promoted document at the live frame's time, playing if the live frame was. */
  handOverPlayback: (time: number, playing: boolean) => void;
  /** Covers the stage with the live frame so a reload holds one page; returns what drops it, null keeps two pages. */
  holdStill?: (live: HTMLIFrameElement) => Promise<(() => void) | null>;
  beforePromote?: (shadow: HTMLIFrameElement) => Promise<void> | void;
};

export function useShadowPreviewReload({
  iframeRef,
  getAdapter,
  pendingSeekRef,
  isRefreshingRef,
  syncTimelineElements,
  setDuration,
  setCurrentTime,
  requestTimelineReady,
  attachIframeShortcutListeners,
  applyPreviewAudioState,
  onPromoted,
  onReloadFailed,
  handOverPlayback,
  holdStill,
  beforePromote,
}: UseShadowPreviewReloadParams) {
  const shadowIframeRef = useRef<HTMLIFrameElement | null>(null);
  const shadowProbeIntervalRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  // Invalidation counter, separate from the live slot's key: bumping it never remounts the live Player.
  const shadowGenRef = useRef(0);
  const pendingCommitRef = useRef<{ gen: number; commit: () => void } | null>(null);
  const acceptedTimelineGenRef = useRef<number | null>(null);
  const visuallyReadyGenRef = useRef<number | null>(null);
  const onPromotedRef = useRef(onPromoted);
  onPromotedRef.current = onPromoted;
  const onReloadFailedRef = useRef(onReloadFailed);
  onReloadFailedRef.current = onReloadFailed;
  const handOverPlaybackRef = useRef(handOverPlayback);
  handOverPlaybackRef.current = handOverPlayback;
  const stopReadyTimerRef = useRef<() => void>(() => {});
  // The shadow still owed a wait budget, so a host step or a reattached frame can arm it again.
  const budgetGenRef = useRef<number | null>(null);
  const shadowFrameLeftPageRef = useRef(false);
  const cancelPendingLoadRef = useRef<() => void>(() => {});
  const stopHoldRef = useRef<() => void>(() => {});
  const shadowUrlRef = useRef("");
  const savesAtRequestRef = useRef(0);
  const revisionAtRequestRef = useRef(0);
  const saveHoldSpentRef = useRef<number | null>(null);
  const beginShadowReloadRef = useRef<(url: string) => void>(() => {});
  const retry = useShadowReloadRetry(shadowGenRef, shadowUrlRef, beginShadowReloadRef);
  const promoteWhenReadyRef = useRef<(gen: number) => void>(() => {});
  const [previewSlots, setPreviewSlots] = useState<PreviewIframeSlot[]>([{ gen: 0, role: "live" }]);
  const slotsRef = useRef(previewSlots);
  slotsRef.current = previewSlots;
  const holdStillRef = useRef(holdStill);
  holdStillRef.current = holdStill;
  const beforePromoteRef = useRef(beforePromote);
  beforePromoteRef.current = beforePromote;
  const hostStepRef = useRef<{ gen: number; settled: boolean } | null>(null);
  const heldRef = useRef<HeldStill | null>(null);
  const copyWaitRef = useRef<CopyWait | null>(null);
  // The newest reload asked for while a still is being taken; it starts once the still is up.
  const holdingUrlRef = useRef<string | null>(null);
  const holdTokenRef = useRef(0);
  const mountedRef = useRef(true);

  const restoringRef = useRef<(() => void) | null>(null);
  const dropRestoring = useCallback(() => {
    const release = restoringRef.current;
    restoringRef.current = null;
    release?.();
  }, []);
  const restoreLive = useCallback(
    (held: HeldStill) => {
      dropRestoring();
      setPreviewSlots([held.liveSlot]);
      pendingSeekRef.current = held.time;
      restoringRef.current = held.release;
      setTimeout(() => {
        if (restoringRef.current === held.release) dropRestoring();
      }, SHADOW_READY_TIMEOUT_MS);
    },
    [pendingSeekRef, dropRestoring],
  );
  const onLiveLoaded = useCallback(() => {
    const release = restoringRef.current;
    restoringRef.current = null;
    if (release) releaseAfterPaint(iframeRef.current, release);
  }, [iframeRef]);

  const stopPendingShadow = useCallback(() => {
    stopReadyTimerRef.current();
    budgetGenRef.current = null;
    shadowFrameLeftPageRef.current = false;
    cancelPendingLoadRef.current();
    stopHoldRef.current();
    pendingCommitRef.current = null;
    acceptedTimelineGenRef.current = null;
    visuallyReadyGenRef.current = null;
  }, []);

  const failShadow = useCallback(
    (gen: number, cause: string) => {
      if (gen !== shadowGenRef.current) return;
      const shadow = shadowIframeRef.current;
      const waitingFor = !shadowPlayerReachable(shadow)
        ? "the page and its runtime to load"
        : pendingCommitRef.current?.gen === gen
          ? "its loaders to clear"
          : acceptedTimelineGenRef.current === gen
            ? "its restore seek to paint"
            : "its timeline to be ready";
      const got = pageGotTo(shadow);
      const errorFrom = firstErrorFrom(shadow);
      const retryAfterMs = pageRetryAfterMs(shadow);
      const failedGen = ++shadowGenRef.current;
      stopPendingShadow();
      shadowIframeRef.current = null;
      isRefreshingRef.current = false;
      pendingSeekRef.current = null;
      const held = heldRef.current;
      heldRef.current = null;
      if (held) restoreLive(held);
      else setPreviewSlots(planShadowDiscard);
      setPreviewReloading(false);
      const message = `The preview did not reload (${cause}). It was still waiting for ${waitingFor}.${got} The previous preview is still showing.`;
      logReload("shadow-failed", { cause, waitingFor });
      const refused = refusedPreviewStatus(cause);
      const askingAgain = retry.afterFailure(cause, failedGen, retryAfterMs) === "asking-again";
      const notAFailureYet = askingAgain || (refused !== null && refused < 500);
      const blame = errorFrom ? ` Its first page error came from: ${errorFrom}.` : "";
      (notAFailureYet ? console.warn : console.error)(`[studio] ${message}${blame}`);
      if (!askingAgain) onReloadFailedRef.current?.(message, errorFrom);
    },
    [stopPendingShadow, retry, isRefreshingRef, pendingSeekRef, restoreLive],
  );

  const gestureSavesOnScreen = useCallback(() => {
    const liveDoc = gestureDocumentOf(iframeRef.current);
    return liveDoc ? studioManualEditSavesIn(liveDoc) : 0;
  }, [iframeRef]);

  const waitThenRetry = useCallback(
    (gen: number, why: string, wait: (retry: () => void) => () => void) => {
      stopReadyTimerRef.current();
      budgetGenRef.current = null;
      stopHoldRef.current();
      logReload("shadow-held", { gen, why });
      stopHoldRef.current = wait(() => {
        logReload("shadow-hold-ended", { gen, why });
        armReadyTimerRef.current(gen);
        promoteWhenReadyRef.current(gen);
      });
      return true;
    },
    [],
  );

  // Nothing replaces the preview under a gesture or while an edit saves, and a shadow requested
  // before a write shows the file before it: once that write has landed, a fresh one loads instead.
  const heldOrStale = useCallback(
    (gen: number) => {
      const liveDoc = gestureDocumentOf(iframeRef.current);
      if (liveDoc && isStudioManualEditGestureLiveIn(liveDoc))
        return waitThenRetry(gen, "gesture", (retry) =>
          afterStudioManualEditGestures(liveDoc, retry),
        );
      // Behind a still the live page is gone, so it has no saves to count; only the file revision tells.
      const savesSame =
        heldRef.current !== null || gestureSavesOnScreen() === savesAtRequestRef.current;
      const written = !savesSame || studioFileRevision() !== revisionAtRequestRef.current;
      const saves = saveHold(saveHoldSpentRef, gen, written);
      if (saves) return waitThenRetry(gen, "save", saves);
      if (!written) return false;
      logReload("shadow-reloaded-after-gesture-save", { gen });
      const url = new URL(shadowUrlRef.current, window.location.origin);
      url.searchParams.set("_t", String(Date.now()));
      beginShadowReloadRef.current(url.toString());
      return true;
    },
    [iframeRef, gestureSavesOnScreen, waitThenRetry],
  );

  const shadowReadyToPromote = useCallback((gen: number) => {
    const shadow = shadowIframeRef.current;
    const pending = pendingCommitRef.current;
    const ready = pending?.gen === gen && visuallyReadyGenRef.current === gen;
    return shadow && pending && ready && gen === shadowGenRef.current ? { shadow, pending } : null;
  }, []);

  const promoteWhenReady = useCallback(
    (gen: number) => {
      const promotable = shadowReadyToPromote(gen);
      if (!promotable || heldOrStale(gen)) return;
      const { shadow, pending } = promotable;
      const step = beforePromoteRef.current;
      if (step && hostStepRef.current?.gen !== gen) {
        hostStepRef.current = { gen, settled: false };
        stopReadyTimerRef.current();
        void hostStepWithin(step, shadow).then(() => {
          if (hostStepRef.current?.gen !== gen) return;
          hostStepRef.current = { gen, settled: true };
          if (!shadowReadyToPromote(gen) && budgetGenRef.current === gen) {
            armReadyTimerRef.current(gen);
          }
          promoteWhenReadyRef.current(gen);
        });
        return;
      }
      if (step && !hostStepRef.current?.settled) return;
      // The live frame kept playing, stopped at the end or was seeked while the shadow loaded.
      const held = heldRef.current;
      const live = getAdapter();
      const liveTime = held ? held.time : live?.getTime();
      const playing = held ? held.playing : usePlayerStore.getState().isPlaying;
      const time = liveTime ?? 0;
      const shadowTime = getAdapter(shadow)?.getTime() ?? 0;
      const moved = Math.abs(time - shadowTime) > MORE_THAN_ONE_FRAME_SECONDS;
      const copies = copyWaitRef.current?.gen === gen ? copyWaitRef.current : null;
      if (copies && !copies.settled) return;
      const now = { playing, moved, time };
      const waitFor = nextCopyWait(copies, now);
      if (liveTime != null && moved && waitFor !== null) getAdapter(shadow)?.seek(liveTime);
      const painted =
        waitFor !== null && restoreSeekPainted(shadow, SHADOW_READY_TIMEOUT_MS, waitFor);
      if (painted) {
        const waiting = startCopyWait(gen, copies, waitFor, now);
        copyWaitRef.current = waiting;
        if (step) armReadyTimerRef.current(gen);
        void Promise.all([previewVideoStarts(shadow), painted]).then(([starts]) => {
          settleCopyWait(waiting, starts);
          promoteWhenReadyRef.current(gen);
        });
        return;
      }
      stopPendingShadow();
      heldRef.current = null;
      live?.pause();
      // The store takes the new document's timeline only now that it is the one on screen, and reads it there.
      const retired = iframeRef.current;
      iframeRef.current = shadow;
      hyperframesPlayerOf(shadow)?.toggleAttribute("inert", false);
      pending.commit();
      usePlayerStore.getState().setPreviewFailed(false);
      shadowIframeRef.current = null;
      attachIframeShortcutListeners();
      applyPreviewAudioState();
      setPreviewSlots((prev) => planShadowPromotion(prev, gen));
      previewLoadShows(shadow, revisionAtRequestRef.current);
      if (liveTime != null) handOverPlaybackRef.current(liveTime, playing);
      if (held) releaseAfterPaint(shadow, held.release);
      announcePreviewPromoted({ retired, live: shadow });
      onPromotedRef.current?.();
      setPreviewReloading(false);
    },
    [
      stopPendingShadow,
      shadowReadyToPromote,
      heldOrStale,
      getAdapter,
      iframeRef,
      attachIframeShortcutListeners,
      applyPreviewAudioState,
    ],
  );
  promoteWhenReadyRef.current = promoteWhenReady;
  const getShadowAdapter = useCallback(() => getAdapter(shadowIframeRef.current), [getAdapter]);
  const isCurrentShadow = useCallback((gen?: number) => gen === shadowGenRef.current, []);
  const liveFrame = useCallback(() => iframeRef.current, [iframeRef]);
  const previewGeneration = useCallback(() => shadowGenRef.current, []);
  const markAdapterReady = useCallback(
    (iframe: HTMLIFrameElement | null, gen: number | undefined, commit: () => void) => {
      if (gen == null || gen !== shadowGenRef.current) return;
      acceptedTimelineGenRef.current = gen;
      const register = () => {
        if (gen !== shadowGenRef.current) return;
        pendingCommitRef.current = { gen, commit };
        promoteWhenReady(gen);
      };
      const painted = restoreSeekPainted(iframe, SHADOW_READY_TIMEOUT_MS);
      if (painted) void painted.then(register);
      else register();
    },
    [promoteWhenReady],
  );

  const { onIframeLoad: onShadowIframeLoad, cancelPendingLoad } = useTimelineSyncCallbacks({
    iframeRef: shadowIframeRef,
    probeIntervalRef: shadowProbeIntervalRef,
    pendingSeekRef,
    isRefreshingRef,
    getAdapter: getShadowAdapter,
    syncTimelineElements,
    setDuration,
    setCurrentTime,
    requestTimelineReady,
    // A hidden shadow gets neither: shortcuts and audio state apply once it is promoted.
    attachIframeShortcutListeners: () => {},
    applyPreviewAudioState: () => {},
    onAdapterReady: markAdapterReady,
    isCurrent: isCurrentShadow,
    hostOwnsDeadline: true,
    liveFrame,
  });
  cancelPendingLoadRef.current = cancelPendingLoad;
  const onShadowPageLoad = useCallback(
    (gen: number) => {
      const refused = refusedPageMessage(shadowIframeRef.current);
      if (refused === null) onShadowIframeLoad(gen);
      else failShadow(gen, refused);
    },
    [onShadowIframeLoad, failShadow],
  );
  const failShadowRef = useRef(failShadow);
  const shadowFrameGenRef = useRef(0);
  failShadowRef.current = failShadow;
  useMountEffect(() =>
    onFrameRefused((iframe, refusal) => {
      if (iframe === shadowIframeRef.current)
        failShadowRef.current(shadowFrameGenRef.current, refusal.message);
    }),
  );

  // The Player reports whether loaders (shader transition, assets) are cleared right now.
  const onShadowReadyChange = useCallback(
    (gen: number, ready: boolean) => {
      if (gen !== shadowGenRef.current) return;
      visuallyReadyGenRef.current = ready ? gen : null;
      if (ready) promoteWhenReady(gen);
    },
    [promoteWhenReady],
  );

  const armReadyTimer = useCallback(
    (gen: number, budgetsSpent = 0) => {
      stopReadyTimerRef.current();
      budgetGenRef.current = gen;
      if (shadowFrameLeftPageRef.current) return;
      const spent = () => {
        if (gen !== shadowGenRef.current) return;
        const frame = shadowIframeRef.current;
        if (frame && !frame.isConnected) {
          shadowFrameLeftPageRef.current = true;
          logReload("shadow-detached", { gen });
          return;
        }
        if (waitsOnServer(frame, SHADOW_READY_TIMEOUT_MS)) {
          logReload("shadow-awaiting-server", { gen });
          armReadyTimerRef.current(gen, budgetsSpent);
          return;
        }
        if (budgetsSpent + 1 < SHADOW_READY_BUDGETS) {
          logReload("shadow-slow", { budgetsSpent: budgetsSpent + 1 });
          armReadyTimerRef.current(gen, budgetsSpent + 1);
          return;
        }
        failShadow(gen, READY_TIMEOUT_CAUSE);
      };
      stopReadyTimerRef.current = seenTimeout(SHADOW_READY_TIMEOUT_MS, spent, (why) =>
        logReload(`shadow-${why}`, { gen }),
      );
    },
    [failShadow],
  );
  const armReadyTimerRef = useRef(armReadyTimer);
  armReadyTimerRef.current = armReadyTimer;

  const setShadowIframeNode = useCallback((node: HTMLIFrameElement | null, frameGen?: number) => {
    if (node) noteFrameAdded(node);
    if (node) hyperframesPlayerOf(node)?.toggleAttribute("inert", true);
    if (frameGen != null && frameGen !== shadowGenRef.current) return;
    shadowIframeRef.current = node;
    shadowFrameGenRef.current = shadowGenRef.current;
    if (!node || !shadowFrameLeftPageRef.current) return;
    shadowFrameLeftPageRef.current = false;
    const gen = budgetGenRef.current;
    if (gen === null || gen !== shadowGenRef.current) return;
    logReload("shadow-reattached", { gen });
    armReadyTimerRef.current(gen);
  }, []);

  const startShadowReload = useCallback(
    (url: string, alone: boolean) => {
      retry.started();
      shadowGenRef.current += 1;
      const gen = shadowGenRef.current;
      stopPendingShadow();
      shadowUrlRef.current = url;
      savesAtRequestRef.current = gestureSavesOnScreen();
      revisionAtRequestRef.current = studioFileRevision();
      armReadyTimer(gen);
      setPreviewSlots((prev) =>
        alone ? planShadowAlone(gen, url) : planShadowReload(prev, gen, url),
      );
      // Thumbnails of the edit wait for the new preview instead of competing with it.
      setPreviewReloading(true);
    },
    [retry, stopPendingShadow, armReadyTimer, gestureSavesOnScreen],
  );

  const beginShadowReload = useCallback(
    (url: string) => {
      if (!mountedRef.current) return;
      const live = iframeRef.current;
      const take = holdStillRef.current;
      if (heldRef.current || !take || !live?.isConnected) {
        startShadowReload(url, heldRef.current !== null);
        return;
      }
      if (holdingUrlRef.current !== null) {
        holdingUrlRef.current = url;
        return;
      }
      holdingUrlRef.current = url;
      const token = ++holdTokenRef.current;
      // Paused first, so the still is the frame the reload resumes from.
      const playing = usePlayerStore.getState().isPlaying;
      getAdapter()?.pause();
      const time = getAdapter()?.getTime() ?? null;
      const liveSlot = slotsRef.current.find((slot) => slot.role === "live");
      void new Promise<(() => void) | null>((resolve) => resolve(take(live)))
        // expected: a still that cannot be taken keeps both pages for this reload, as before
        .catch(() => null)
        .then((release) => {
          if (token !== holdTokenRef.current) {
            release?.();
            return;
          }
          const latest = holdingUrlRef.current ?? url;
          holdingUrlRef.current = null;
          if (release && liveSlot && iframeRef.current === live) {
            heldRef.current = { release, time, playing, liveSlot, liveIframe: live };
          } else {
            release?.();
            if (playing) getAdapter()?.play();
          }
          startShadowReload(latest, heldRef.current !== null);
        });
    },
    [iframeRef, getAdapter, startShadowReload],
  );
  beginShadowReloadRef.current = beginShadowReload;

  // Composition switch (not an edit reload): drop any in-flight shadow.
  const resetPreviewSlots = useCallback(() => {
    retry.cancel();
    shadowGenRef.current += 1;
    stopPendingShadow();
    shadowIframeRef.current = null;
    isRefreshingRef.current = false;
    pendingSeekRef.current = null;
    usePlayerStore.getState().setTimelineReady(false);
    usePlayerStore.getState().setIsPlaying(false);
    const held = heldRef.current;
    heldRef.current = null;
    holdingUrlRef.current = null;
    holdTokenRef.current += 1;
    dropRestoring();
    setPreviewSlots(held ? [held.liveSlot] : planShadowDiscard);
    held?.release();
    setPreviewReloading(false);
  }, [retry, stopPendingShadow, isRefreshingRef, pendingSeekRef, dropRestoring]);

  useMountEffect(() => {
    mountedRef.current = true;
    const forgetStage = setPreviewStageUnseen(() => stageUnseen(iframeRef.current));
    return () => {
      forgetStage();
      mountedRef.current = false;
      retry.cancel();
      stopPendingShadow();
      heldRef.current?.release();
      heldRef.current = null;
      holdTokenRef.current += 1;
      dropRestoring();
      setPreviewReloading(false);
    };
  });

  return {
    previewSlots,
    onShadowIframeLoad: onShadowPageLoad,
    onShadowReadyChange,
    onShadowError: failShadow,
    setShadowIframeNode,
    beginShadowReload,
    resetPreviewSlots,
    previewGeneration,
    onLiveLoaded,
  };
}
