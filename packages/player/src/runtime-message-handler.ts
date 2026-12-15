/**
 * Routes postMessages from the composition iframe to the appropriate handlers.
 *
 * Accepts the raw MessageEvent and delegates through typed callbacks so the
 * web component keeps its state fields private and this module stays stateless.
 */

import {
  applyRuntimeStateMessage,
  type PlaybackState,
  type PlaybackStateCallbacks,
} from "./playback-state.js";
import type { ShaderLoaderState } from "./shader-loader-state.js";
import type { ShaderTransitionState } from "./shader-options.js";
import { inspectRuntimeProtocol } from "@hyperframes/core/runtime/protocol";
import { readFrameList } from "./frame-list.js";
import { STUDIO_PREVIEW_ERROR_MESSAGE } from "@hyperframes/core/studio-preview-mark";
import {
  parseStaticComposition,
  STATIC_COMPOSITION,
  type StaticComposition,
} from "@hyperframes/core/runtime/composition-length";

type SceneRecord = { id: string; start: number; duration: number };

function extractScenes(raw: unknown): SceneRecord[] {
  return readFrameList("scenes", raw).filter(
    (s): s is SceneRecord =>
      typeof s === "object" &&
      s !== null &&
      typeof (s as Record<string, unknown>)["id"] === "string" &&
      typeof (s as Record<string, unknown>)["start"] === "number" &&
      typeof (s as Record<string, unknown>)["duration"] === "number",
  );
}

export interface MessageHandlerCallbacks extends PlaybackStateCallbacks {
  getPlaybackState: () => PlaybackState;
  setPlaybackState: (next: PlaybackState) => void;
  getShaderLoadingMode: () => string;
  shaderLoader: ShaderLoaderState;
  setCompositionSize: (width: number, height: number) => void;
  sendControl: (action: string, extra?: Record<string, unknown>) => void;
  getIframeDoc: () => Document | null;
  getCompositionUrl: () => string | null;
  /** Invoked when the iframe runtime posts `{type: "ready"}` — the player
   *  uses it to replay current bridge state (mute, volume, playback rate) so
   *  control messages sent before the iframe's listener registered aren't lost. */
  onRuntimeReady: () => void;
  /** Invoked when the runtime reports its composition assets settled. */
  onRuntimeAssetsReady?: (timedOut: boolean) => void;
  onRuntimeDataApplied?: (channel: unknown, requestId: unknown) => void;
  onRuntimeDataError?: (channel: unknown, requestId: unknown, message: unknown) => void;
  /** Invoked when the runtime posts a finite positive timeline duration. The
   *  player uses this as the cross-origin readiness signal because the
   *  same-origin composition probe cannot inspect CDN iframes. */
  onRuntimeTimelineReady: (duration: number, assetsReady: boolean | undefined) => void;
  /** The frame's own static read, posted before its runtime boots, for a player that can't read the frame. */
  onStaticComposition?: (read: StaticComposition) => void;
  onFrameError?: (message: unknown) => void;
  setBuffering?: (buffering: boolean) => void;
  setRuntimeFps?: (fps: number) => void;
  setRuntimeOwnsPlayRange?: (owns: boolean) => void;
  setRuntimeAnnounces?: (announces: boolean) => void;
  /** Called with the scene list whenever a "timeline" message is received. */
  setScenes: (scenes: SceneRecord[]) => void;
  /** Return false to ignore the iframe runtime's audible-media autoplay fallback.
   *  Slideshow embeds keep iframe media under native element ownership because
   *  presenter/audience sync mirrors those media events directly. */
  shouldPromoteMediaAutoplayFallback?: () => boolean;
  onParentCopies?: () => void;
}

// fallow-ignore-next-line complexity
export function handleRuntimeMessage(
  event: MessageEvent,
  frameWindow: Window | null,
  callbacks: MessageHandlerCallbacks,
): void {
  if (event.source !== frameWindow) return;
  const data = event.data as Record<string, unknown> | undefined;
  if (!data || data["source"] !== "hf-preview") return;
  if (data["type"] === STUDIO_PREVIEW_ERROR_MESSAGE) {
    callbacks.onFrameError?.(data["message"]);
    return;
  }
  const protocol = inspectRuntimeProtocol(data);
  if (protocol.status === "unsupported") {
    callbacks.dispatchEvent(
      new CustomEvent("runtimeprotocolerror", {
        detail: { code: protocol.code, receivedVersion: protocol.receivedVersion },
      }),
    );
    return;
  }
  callbacks.setRuntimeFps?.(protocol.fps);
  const ownsPlayRange =
    protocol.status === "supported" && protocol.metadata.capabilities.includes("play-range");
  callbacks.setRuntimeOwnsPlayRange?.(ownsPlayRange);
  callbacks.setRuntimeAnnounces?.(
    protocol.status === "supported" && protocol.metadata.capabilities.includes("announce-timeline"),
  );

  if (data["type"] === "shader-transition-state") {
    const state: ShaderTransitionState =
      data["state"] && typeof data["state"] === "object"
        ? (data["state"] as ShaderTransitionState)
        : {};
    callbacks.shaderLoader.update(state, callbacks.getShaderLoadingMode());
    callbacks.dispatchEvent(
      new CustomEvent("shadertransitionstate", {
        detail: { compositionId: data["compositionId"], state },
      }),
    );
    return;
  }

  if (data["type"] === "preview-timing") {
    const timing = data["timing"];
    if (timing && typeof timing === "object")
      callbacks.dispatchEvent(new CustomEvent("previewtiming", { detail: timing }));
    return;
  }

  if (data["type"] === STATIC_COMPOSITION) {
    const read = parseStaticComposition(data);
    if (read) callbacks.onStaticComposition?.(read);
    return;
  }

  if (data["type"] === "ready") {
    callbacks.onRuntimeReady();
    return;
  }

  if (data["type"] === "assets-ready") {
    callbacks.onRuntimeAssetsReady?.(data["timedOut"] === true);
    return;
  }

  if (data["type"] === "runtime-data-error") {
    callbacks.onRuntimeDataError?.(data["channel"], data["requestId"], data["message"]);
    return;
  }

  if (data["type"] === "runtime-data-applied") {
    callbacks.onRuntimeDataApplied?.(data["channel"], data["requestId"]);
    return;
  }

  if (data["type"] === "state") {
    const buffering = data["buffering"] === true;
    callbacks.setPlaybackState(
      applyRuntimeStateMessage(
        {
          frame: (data["frame"] as number) ?? 0,
          currentTime: data["currentTime"] as number | undefined,
          ended: typeof data["ended"] === "boolean" ? data["ended"] : undefined,
          isPlaying: !!data["isPlaying"],
          ownsRange: ownsPlayRange,
          playSeq: typeof data["playSeq"] === "number" ? data["playSeq"] : undefined,
          buffering,
        },
        protocol.fps,
        callbacks.getPlaybackState(),
        callbacks,
      ),
    );
    callbacks.setBuffering?.(buffering);
    return;
  }

  if (data["type"] === "parent-copies") {
    callbacks.media.setupFromList(data["media"], callbacks.getCompositionUrl());
    callbacks.onParentCopies?.();
    return;
  }

  if (data["type"] === "media-autoplay-blocked") {
    if (callbacks.shouldPromoteMediaAutoplayFallback?.() === false) return;
    let iframeDoc: Document | null = null;
    try {
      iframeDoc = callbacks.getIframeDoc();
    } catch {
      /* cross-origin */
    }
    if (!iframeDoc) callbacks.media.setupFromList(data["media"], callbacks.getCompositionUrl());
    callbacks.media.promoteToParentProxy((t, opts) => callbacks.media.mirrorTime(t, opts));
    return;
  }

  if (data["type"] === "timeline" && (data["durationInFrames"] as number) > 0) {
    const declaredDuration = Number(data["durationSeconds"]);
    const frameDuration = Number(data["durationInFrames"]);
    const duration =
      Number.isFinite(declaredDuration) && declaredDuration > 0
        ? declaredDuration
        : frameDuration / protocol.fps;
    if (
      Number.isFinite(data["compositionWidth"]) &&
      (data["compositionWidth"] as number) > 0 &&
      Number.isFinite(data["compositionHeight"]) &&
      (data["compositionHeight"] as number) > 0
    ) {
      callbacks.setCompositionSize(
        data["compositionWidth"] as number,
        data["compositionHeight"] as number,
      );
    }
    if (Number.isFinite(duration) && duration > 0) {
      const pb = callbacks.getPlaybackState();
      callbacks.setPlaybackState({ ...pb, duration });
      callbacks.updateControlsTime(pb.currentTime, duration);
      callbacks.onRuntimeTimelineReady(
        duration,
        typeof data["assetsReady"] === "boolean" ? data["assetsReady"] : undefined,
      );
    }
    callbacks.setScenes(extractScenes(data["scenes"]));
    return;
  }

  if (
    data["type"] === "stage-size" &&
    // Finite-check like the timeline branch above: `> 0` alone lets
    // Infinity through, which scales the iframe to 0 and blanks it.
    Number.isFinite(data["width"]) &&
    (data["width"] as number) > 0 &&
    Number.isFinite(data["height"]) &&
    (data["height"] as number) > 0
  ) {
    callbacks.setCompositionSize(data["width"] as number, data["height"] as number);
  }
}
