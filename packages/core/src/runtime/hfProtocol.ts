import type { RuntimeColorGradingApi } from "./colorGradingApi";
import type { CompositionLengthSource } from "./compositionLength";
import type { PausedVideoFrameProvider } from "./pausedVideoFrames";
import type { RuntimeSeekOptions } from "./types";

/** Media the engine pre-extracts (BeginFrame Chrome cannot play it). Times in seconds; volume 0-1. */
export interface HfMediaElement {
  elementId: string;
  src: string;
  startTime: number;
  endTime: number;
  mediaOffset?: number;
  volume?: number;
  hasAudio?: boolean;
}

/** One shader transition from @hyperframes/shader-transitions, in seconds; no `shader` means a CSS crossfade. */
export interface HfTransitionMeta {
  time: number;
  duration: number;
  shader?: string;
  ease: string;
  fromScene: string;
  toScene: string;
}

/** The engine reads `duration` and calls `seek(time)`, which must draw that time deterministically. */
export interface HfProtocol {
  colorGrading?: RuntimeColorGradingApi;
  onSwallowed?: (label: string, err: unknown) => void;
  seek?: (timeSeconds: number, options?: RuntimeSeekOptions) => void;
  duration?: number;
  lengthSource?: CompositionLengthSource;
  durationSource?: {
    source: "authored" | "derived" | "unresolved";
    seconds: number | null;
    pendingClips: number;
  };
  /** Where the latest animation's first cycle ends, in seconds (not media or the declared length). */
  animationEnd?: () => number | null;
  /** A clip's span on the composition clock, as the renderer resolves it; end is Infinity for the root. */
  clipWindow?: (el: Element) => { start: number; end: number } | null;
  /** The source time a frame source on the element is asked for at composition time `time`. */
  sourceTimeAt?: (el: Element, time: number) => number;
  /** Lets media play while the transport is paused, out of the runtime's reach; always release. */
  leasePausedMedia?: (el: HTMLMediaElement) => void;
  releasePausedMedia?: (el: HTMLMediaElement) => void;
  setPausedVideoFrameProvider?: (provider: PausedVideoFrameProvider | null) => void;
  setLoopStart?: (seconds: number | null) => void;
  redraws?: number;
  audioMeter?: {
    start(): void;
    stop(): void;
    read(): {
      master: { l: number; r: number };
      groups: Record<string, { l: number; r: number }>;
    };
  };
  /** Setup no adapter sees (meshes, shader compiles): runtime and player wait for every promise here. */
  buildReady?: Record<string, PromiseLike<unknown>>;
  media?: HfMediaElement[];
  transitions?: HfTransitionMeta[];
}

declare global {
  interface Window {
    __hf?: HfProtocol;
  }
}
