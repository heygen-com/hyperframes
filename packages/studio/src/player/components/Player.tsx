import { buildProjectApiPath } from "../../utils/projectRouting";
import { forwardRef, useEffect, useLayoutEffect, useRef, useState } from "react";
import { installAcceleratedCanvasTracker } from "@hyperframes/core/page-motion-blur";
import { useMountEffect } from "../../hooks/useMountEffect";
import { HyperframesLoader } from "../../components/ui";
import { FilmPreviewFailed } from "./PreviewFailed";
import { usePlayerStore } from "../store/playerStore";
import { announcePreviewDocumentLoaded, announcePreviewPromoted } from "../sceneSwap";
import {
  clearFrameRef,
  DEFAULT_PREVIEW_ERROR,
  enableInteractiveIframe,
  expectTicketedPage,
  handFrameToRef,
  hideWhileLoading,
  type PreviewFailure,
  failureFrom,
  previewPath,
  READY_TIMED_OUT,
  timeoutAtLoadLimit,
  withRetryParam,
} from "./playerSwap";
import type { IframeWindow } from "../lib/playbackTypes";
import { watchPreviewFrame } from "../lib/bridgePlayback";
import {
  type DocumentTicket,
  documentTicketMissing,
  fetchDocumentTicket,
  previewUnderFrameToken,
  underCurrentFrameToken,
  underDocumentTicket,
} from "../lib/frameToken";
import { retirePreviewEditingClient, watchStudioNavigations } from "../lib/previewChannel";
import { type AssetWaitState, waitForPreviewAssets } from "./previewAssetWait";
import { getShaderTransitionLoading, isRecord, previewReadiness } from "./previewReadiness";
import { afterRegistration } from "./playerModule";
import { failOnceServed, noteFrameAdded } from "../hooks/shadowPagePhase";
if (typeof window !== "undefined") installAcceleratedCanvasTracker();

interface PlayerProps {
  projectId?: string;
  directUrl?: string;
  onLoad: () => void;
  /** Fires once the loaded document is painted and every loader (shader, assets) has cleared. */
  onReadyToShowChange?: (ready: boolean) => void;
  readyWhileShaderWarms?: boolean;
  onPreviewError?: (message: string) => void;
  onCompositionLoadingChange?: (loading: boolean) => void;
  onPainted?: (details: { iframe: HTMLIFrameElement; startedAt: number; loadId: number }) => void;
  portrait?: boolean;
  style?: React.CSSProperties;
  suppressLoadingOverlay?: boolean;
  loadingUi?: "studio" | "host";
  noLoadTimeout?: boolean;
  sandboxOrigin?: "opaque";
  isPlayTarget?: boolean;
}

type Attempt = { role: "first" | "retry" | "background"; reads: AbortController };
/** The credential an attempt loads (a later Retry's fallback), and the URL it mounts it at. */
type AttemptSrc = Record<"prefer" | "bust", (src: string) => string>;
const AS_READ: AttemptSrc = { prefer: (src) => src, bust: (src) => src };

interface HyperframesPlayerElement extends HTMLElement {
  iframeElement: HTMLIFrameElement;
  ready?: boolean;
  painted?: boolean;
}

const COMPOSITION_LOADING_OVERLAY_DELAY_MS = 400;
const PREVIEW_BOOT_DEADLINE_MS = 5000;

export function shouldShowCompositionLoadingOverlay(compositionLoading: boolean): boolean {
  return compositionLoading;
}

export function readPreviewErrorMessage(event: Event): string {
  if (!(event instanceof CustomEvent) || !isRecord(event.detail)) return DEFAULT_PREVIEW_ERROR;
  return typeof event.detail.message === "string" && event.detail.message.trim()
    ? event.detail.message
    : DEFAULT_PREVIEW_ERROR;
}

/** Props as last committed, read at call time: a player outlives its first props (a shadow promoted in place). */
function useCommitted<T>(value: T) {
  const held = useRef(value);
  useLayoutEffect(() => {
    held.current = value;
  });
  return held;
}

const studioDraws = (wait: boolean, loadingUi: PlayerProps["loadingUi"]) =>
  wait && loadingUi !== "host";

const runtimeBootedIn = (iframe: HTMLIFrameElement) =>
  (iframe.contentWindow as IframeWindow | null)?.__playerReady === true;

/**
 * Renders a composition preview using the <hyperframes-player> web component.
 *
 * The web component handles iframe scaling, dimension detection, and
 * ResizeObserver internally. This wrapper bridges its inner iframe to the
 * forwarded ref so useTimelinePlayer can access it for clip manifest parsing,
 * timeline probing, and DOM inspection.
 */
export const Player = forwardRef<HTMLIFrameElement, PlayerProps>(
  (
    {
      projectId,
      directUrl,
      onLoad,
      onReadyToShowChange,
      readyWhileShaderWarms,
      onPreviewError,
      onCompositionLoadingChange,
      onPainted,
      portrait,
      style,
      suppressLoadingOverlay,
      noLoadTimeout,
      ...host
    },
    ref,
  ) => {
    const containerRef = useRef<HTMLDivElement>(null);
    const loadCountRef = useRef(0);
    const assetPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const assetFadeRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const retryPreviewRef = useRef<(() => void) | null>(null);
    const loadIdRef = useRef(0);
    const retryCountRef = useRef(0);
    const committed = useCommitted({ onLoad, onReadyToShowChange, onPreviewError, onPainted, ref });
    const [loaded, setLoaded] = useState(false);
    const [assetsLoading, setAssetsLoading] = useState<AssetWaitState>(false);
    const [assetOverlayVisible, setAssetOverlayVisible] = useState(false);
    const [assetOverlayFading, setAssetOverlayFading] = useState(false);
    const [assetWaitLong, setAssetWaitLong] = useState(false);
    const [shaderTransitionLoading, setShaderTransitionLoading] = useState(false);
    const [compositionLoading, setCompositionLoading] = useState(true);
    const [painted, setPainted] = useState(false);
    const [compositionOverlayDeferred, setCompositionOverlayDeferred] = useState(true);
    const [previewError, setPreviewError] = useState<string | null>(null);
    const failPreview = (message: string, cause = message) => {
      committed.current.onPreviewError?.(cause);
      setPreviewError(message);
      setCompositionLoading(false);
    };

    // eslint-disable-next-line no-restricted-syntax
    useEffect(() => {
      if (!compositionLoading) {
        setCompositionOverlayDeferred(true);
        return;
      }
      const timer = setTimeout(
        () => setCompositionOverlayDeferred(false),
        COMPOSITION_LOADING_OVERLAY_DELAY_MS,
      );
      return () => clearTimeout(timer);
    }, [compositionLoading]);

    useMountEffect(() => {
      const container = containerRef.current;
      if (!container) return;

      const previewSource =
        directUrl || (projectId ? buildProjectApiPath(projectId, "/preview") : null);
      if (!previewSource) return;
      // The Studio server puts the runtime in every page it answers a project preview frame with; a direct URL may be any page.
      const carriesRuntime = !directUrl;

      const opaque = host.sandboxOrigin === "opaque";
      const plainSrc = previewPath(previewSource);
      // The attempt whose callbacks count, the player showing, and the one loading to take its place.
      let current: Attempt = { role: "first", reads: new AbortController() };
      let shown: { iframe: HTMLIFrameElement; unmount: () => void } | null = null;
      let candidate: (() => void) | null = null;
      let knownSrc: string | null = null;
      const isCurrent = (attempt: Attempt) => attempt === current && !attempt.reads.signal.aborted;
      const retireCandidate = () => {
        candidate?.();
        candidate = null;
      };

      const fail = (attempt: Attempt, failure: PreviewFailure) => {
        if (isCurrent(attempt) && attempt.role !== "background")
          failPreview(failure.message, failure.cause);
      };
      const settle = (
        attempt: Attempt,
        read: string | null,
        ticket: DocumentTicket | null,
        pick?: Partial<AttemptSrc>,
      ) => {
        const { prefer, bust } = { ...AS_READ, ...pick };
        if (!isCurrent(attempt)) return;
        if (read === null || (opaque && documentTicketMissing(read, ticket)))
          return fail(attempt, READY_TIMED_OUT);
        knownSrc = prefer(read);
        const src = bust(knownSrc);
        afterRegistration(
          () => {
            if (isCurrent(attempt)) mount(attempt, src, ticket);
          },
          (err: unknown) => fail(attempt, failureFrom(err)),
        );
      };
      const begin = (
        role: Attempt["role"],
        readFor: (signal: AbortSignal) => string | Promise<string | null>,
        pick?: Partial<AttemptSrc>,
      ): Attempt => {
        const attempt: Attempt = { role, reads: new AbortController() };
        current.reads.abort();
        current = attempt;
        retireCandidate();
        const read = readFor(attempt.reads.signal);
        if (typeof read === "string" && !opaque) settle(attempt, read, null, pick);
        else {
          const ticket = opaque ? fetchDocumentTicket(plainSrc, attempt.reads.signal) : null;
          void Promise.all([read, ticket]).then(
            ([src, t]) => settle(attempt, src, t, pick),
            (err: unknown) => fail(attempt, failureFrom(err)),
          );
        }
        return attempt;
      };

      const retryPreview = () => {
        const attempt = ++retryCountRef.current;
        usePlayerStore.getState().setIsPlaying(false);
        setPreviewError(null);
        setCompositionLoading(true);
        const from = knownSrc ?? plainSrc;
        begin("retry", (signal) => (opaque ? underCurrentFrameToken(from, signal) : from), {
          bust: (src) => withRetryParam(src, attempt),
        });
      };
      retryPreviewRef.current = retryPreview;

      const mount = (attempt: Attempt, src: string, ticket: DocumentTicket | null) => {
        const asCandidate = shown !== null;
        // Create the web component imperatively to avoid JSX custom-element typing.
        const player = document.createElement("hyperframes-player") as HyperframesPlayerElement;
        const iframe = player.iframeElement;
        const isShown = () => shown?.iframe === iframe;
        const stopWatchingLoads = watchStudioNavigations(iframe);
        expectTicketedPage(iframe, opaque, ticket);
        noteFrameAdded(iframe);
        let stopServerWait = () => {};
        const preventToggle = (e: Event) => e.stopImmediatePropagation();
        const handleShaderTransitionState = (event: Event) => {
          const loading = getShaderTransitionLoading(event);
          if (loading !== null && isShown()) setShaderTransitionLoading(loading);
        };
        let loadedDocument: Document | null = null;
        let frameLoaded = false;
        let assetPoll: ReturnType<typeof setInterval> | null = null;
        const startedAt = performance.now();
        const loadId = ++loadIdRef.current;
        // Past ready the player times nothing, so a candidate gets the player's own load limit to paint.
        let paintDeadline: ReturnType<typeof setTimeout> | undefined;
        const promote = () => {
          player.removeEventListener("ready", armPaintDeadline);
          clearTimeout(paintDeadline);
          const retired = shown;
          shown = { iframe, unmount };
          candidate = null;
          hideWhileLoading(player, false);
          handFrameToRef(committed.current.ref, iframe);
          retired?.unmount();
          if (retired) announcePreviewPromoted({ retired: retired.iframe, live: iframe });
          handleReady();
          if (frameLoaded) handleLoad();
        };
        const armPaintDeadline = (event: Event) => {
          paintDeadline = timeoutAtLoadLimit(event, () => drop(READY_TIMED_OUT));
        };
        const handleReady = () => {
          stopServerWait();
          if (!isShown()) return;
          setPreviewError(null);
          setCompositionLoading(false);
          if (iframe.contentDocument && runtimeBootedIn(iframe)) handleLoad();
        };
        const handlePainted = () => {
          if (!isShown() && isCurrent(attempt)) promote();
          if (!isShown()) return;
          setPainted(true);
          committed.current.onPainted?.({ iframe, startedAt, loadId });
        };
        const drop = (failure: PreviewFailure) => {
          if (candidate === unmount) candidate = null;
          unmount();
          fail(attempt, failure);
        };
        const handleError = (event: Event) => {
          const message = readPreviewErrorMessage(event);
          stopServerWait();
          if (!isShown()) return drop({ message });
          stopServerWait = failOnceServed(iframe, () => failPreview(message));
        };
        let connecting = false;
        const isPreNavigationBlankLoad = () =>
          connecting && !iframe.hasAttribute("src") && !iframe.hasAttribute("srcdoc");
        const handleLoad = () => {
          if (isPreNavigationBlankLoad()) return;
          frameLoaded = true;
          if (!isShown()) return;
          const doc = iframe.contentDocument;
          if (doc && doc === loadedDocument) return;
          loadedDocument = doc;
          loadCountRef.current++;
          setLoaded(true);
          setShaderTransitionLoading(false);
          setCompositionLoading(!player.ready);
          setPainted(Boolean(player.painted));
          // Reveal animation on reload (hot-reload, composition switch)
          if (loadCountRef.current > 1) {
            container.classList.remove("preview-revealing");
            void container.offsetWidth;
            container.classList.add("preview-revealing");
            const onEnd = () => container.classList.remove("preview-revealing");
            container.addEventListener("animationend", onEnd, { once: true });
          }
          committed.current.onLoad();
          announcePreviewDocumentLoaded(iframe);

          // The media overlay stays up until every <video>/<audio> and Lottie asset can play, for at most 10 s.
          // A later load skips it: its assets are cached, and the overlay would only flash.
          if (assetPollRef.current) clearInterval(assetPollRef.current);
          assetPollRef.current = null;
          const load = loadCountRef.current;
          waitForPreviewAssets(iframe, {
            refresh: load > 1,
            pollRef: assetPollRef,
            isCurrent: () => loadCountRef.current === load && isShown(),
            setLoading: setAssetsLoading,
          });
          assetPoll = assetPollRef.current;
        };

        const unmount = () => {
          clearTimeout(paintDeadline);
          stopServerWait();
          player.removeEventListener("ready", armPaintDeadline);
          iframe.removeEventListener("load", handleLoad);
          player.removeEventListener("click", preventToggle, { capture: true });
          player.removeEventListener("shadertransitionstate", handleShaderTransitionState);
          player.removeEventListener("ready", handleReady);
          player.removeEventListener("painted", handlePainted);
          player.removeEventListener("error", handleError);
          if (assetPoll !== null && assetPollRef.current === assetPoll) {
            clearInterval(assetPoll);
            assetPollRef.current = null;
          }
          retirePreviewEditingClient(iframe);
          stopWatchingLoads();
          // `remove()`, not `removeChild`: the element may be detached already, and a throw reaches the error boundary.
          player.remove();
          clearFrameRef(committed.current.ref, iframe);
        };

        // Attach lifecycle listeners before assigning src or connecting the
        // custom element. A warm local iframe can otherwise finish before
        // Studio observes its load and never initialize the timeline.
        iframe.addEventListener("load", handleLoad);
        player.addEventListener("click", preventToggle, { capture: true });
        player.addEventListener("shadertransitionstate", handleShaderTransitionState);
        player.addEventListener("ready", handleReady);
        player.addEventListener("painted", handlePainted);
        player.addEventListener("error", handleError);

        // Sealed before the ref (useTimelinePlayer's bridge) sees the frame, never unsealed: a host may seal it too.
        if (opaque) player.toggleAttribute("sandbox-origin", true);
        if (opaque && carriesRuntime) player.toggleAttribute("src-carries-runtime", true);
        if (asCandidate) {
          candidate = unmount;
          player.addEventListener("ready", armPaintDeadline, { once: true });
        } else {
          shown = { iframe, unmount };
          handFrameToRef(committed.current.ref, iframe);
        }

        player.setAttribute("shader-capture-scale", "1");
        player.setAttribute("shader-loading", "player");
        player.setAttribute("low-power-idle", "");
        player.toggleAttribute(
          "no-load-timeout",
          noLoadTimeout === true && !asCandidate && attempt.role !== "retry",
        );
        player.setAttribute("width", String(portrait ? 1080 : 1920));
        player.setAttribute("height", String(portrait ? 1920 : 1080));
        player.style.width = "100%";
        player.style.height = "100%";
        player.style.display = "block";
        player.style.background = "transparent";
        player.setAttribute("src", underDocumentTicket(src, ticket));
        hideWhileLoading(player, asCandidate);
        connecting = true;
        try {
          container.appendChild(player);
        } finally {
          connecting = false;
        }
        watchPreviewFrame(iframe);

        enableInteractiveIframe(player);
      };

      let fresher: string | null = null;
      const onStale = (fresh: string) => {
        if (!isCurrent(firstAttempt)) return;
        if (shown) begin("background", () => fresh);
        else fresher = fresh;
      };
      const firstAttempt = begin(
        "first",
        (signal) => (opaque ? previewUnderFrameToken(plainSrc, onStale, signal) : plainSrc),
        { prefer: (src) => fresher ?? src },
      );

      return () => {
        current.reads.abort();
        retryPreviewRef.current = null;
        retireCandidate();
        shown?.unmount();
        shown = null;
      };
    });

    // Surface a "Continue anyway" escape hatch once the asset wait drags on.
    // eslint-disable-next-line no-restricted-syntax
    useEffect(() => {
      if (assetsLoading !== true) {
        setAssetWaitLong(false);
        return;
      }
      const timer = setTimeout(() => setAssetWaitLong(true), 3000);
      return () => clearTimeout(timer);
    }, [assetsLoading]);

    useEffect(() => {
      if (assetFadeRef.current) {
        clearTimeout(assetFadeRef.current);
        assetFadeRef.current = null;
      }

      if (assetsLoading === true) {
        setAssetOverlayVisible(true);
        setAssetOverlayFading(false);
        return;
      }

      setAssetOverlayFading(true);
      assetFadeRef.current = setTimeout(() => {
        setAssetOverlayVisible(false);
        setAssetOverlayFading(false);
        assetFadeRef.current = null;
      }, 240);

      return () => {
        if (assetFadeRef.current) {
          clearTimeout(assetFadeRef.current);
          assetFadeRef.current = null;
        }
      };
    }, [assetsLoading]);

    const handleContinueAnyway = () => {
      if (assetPollRef.current) {
        clearInterval(assetPollRef.current);
        assetPollRef.current = null;
      }
      setAssetsLoading(false);
    };

    const { firstFrameShown, readyToShow } = previewReadiness({
      loaded,
      painted,
      compositionLoading,
      shaderTransitionLoading,
      previewError,
      assetsLoading,
      readyWhileShaderWarms,
    });
    // Work waiting on the boot starts at the first frame, while media still buffers.
    useEffect(() => {
      if (firstFrameShown) usePlayerStore.getState().markPreviewBooted();
    }, [firstFrameShown]);
    // `painted` means the player's own loader has finished fading; two frames of grace on top.
    useEffect(() => {
      if (!readyToShow) {
        committed.current.onReadyToShowChange?.(false);
        return;
      }
      let second = 0;
      const first = requestAnimationFrame(() => {
        second = requestAnimationFrame(() => committed.current.onReadyToShowChange?.(true));
      });
      return () => {
        cancelAnimationFrame(first);
        cancelAnimationFrame(second);
      };
    }, [readyToShow, committed]);

    useEffect(() => {
      if (previewError) usePlayerStore.getState().markPreviewBooted();
    }, [previewError]);

    useEffect(() => {
      const timer = setTimeout(
        () => usePlayerStore.getState().markPreviewBooted(),
        PREVIEW_BOOT_DEADLINE_MS,
      );
      return () => clearTimeout(timer);
    }, [projectId]);

    const compositionWaitShown =
      !suppressLoadingOverlay &&
      !compositionOverlayDeferred &&
      shouldShowCompositionLoadingOverlay(compositionLoading);
    const assetWaitShown =
      assetOverlayVisible && !shaderTransitionLoading && !compositionWaitShown && !previewError;
    const showCompositionOverlay = studioDraws(compositionWaitShown, host.loadingUi);
    const showAssetOverlay = studioDraws(assetWaitShown, host.loadingUi);

    useEffect(() => {
      onCompositionLoadingChange?.(compositionWaitShown || assetWaitShown);
    }, [onCompositionLoadingChange, compositionWaitShown, assetWaitShown]);

    return (
      <div
        className="relative w-full h-full max-w-full max-h-full overflow-hidden flex items-center justify-center"
        style={style}
      >
        <div ref={containerRef} className="w-full h-full" />
        {showCompositionOverlay && (
          <div
            className="absolute inset-0 bg-black flex items-center justify-center z-30 select-none"
            data-hyperframes-ignore=""
            data-testid="composition-loading-overlay"
            draggable={false}
            onDragStart={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onPointerDown={(event) => event.preventDefault()}
          >
            <HyperframesLoader
              title="Loading composition"
              detail="Preparing the Studio preview."
              size={56}
            />
          </div>
        )}
        {showAssetOverlay && (
          <div
            className="absolute inset-0 bg-black flex items-center justify-center z-20 select-none"
            data-hyperframes-ignore=""
            draggable={false}
            style={{
              opacity: assetOverlayFading ? 0 : 1,
              pointerEvents: assetOverlayFading ? "none" : "auto",
              transition: "opacity 180ms ease-in",
            }}
            onDragStart={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
          >
            <div className="flex flex-col items-center gap-3">
              <HyperframesLoader
                title="Preparing preview assets"
                detail="Waiting for media and motion assets before playback starts."
                size={56}
              />
              {assetWaitLong && (
                <button
                  type="button"
                  onClick={handleContinueAnyway}
                  className="px-3 py-1.5 text-[11px] rounded-md border border-neutral-700 text-neutral-300 hover:border-neutral-500 hover:bg-neutral-800 transition-colors"
                >
                  Continue anyway
                </button>
              )}
            </div>
          </div>
        )}
        {previewError && (
          <FilmPreviewFailed
            message={previewError}
            isPlayTarget={host.isPlayTarget}
            onRetry={() => retryPreviewRef.current?.()}
          />
        )}
      </div>
    );
  },
);

Player.displayName = "Player";
