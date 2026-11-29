// `window.__hf`: the one declaration of what the runtime puts on a page and the renderer reads back.
import type { RuntimeColorGradingApi } from "./colorGrading";
import type { CompositionLengthSource } from "./compositionLength";
import type { PausedVideoFrameProvider } from "./pausedVideoFrames";
import type { RuntimeSeekOptions } from "./types";

/** A <video> or <audio> the engine handles: BeginFrame Chrome cannot play media, so it pre-extracts it. */
export interface HfMediaElement {
  /** DOM id of the <video> or <audio> element */
  elementId: string;
  /** Source file path or URL */
  src: string;
  /** When in the composition this element appears (seconds) */
  startTime: number;
  /** When in the composition this element disappears (seconds) */
  endTime: number;
  /** Offset into the source file (seconds, default: 0) */
  mediaOffset?: number;
  /** Audio volume 0-1 (default: 1) */
  volume?: number;
  /** Whether this element has audio that should be extracted */
  hasAudio?: boolean;
}

/** One shader transition, written by @hyperframes/shader-transitions for the producer to blend scenes. */
export interface HfTransitionMeta {
  /** Time the transition starts (seconds) */
  time: number;
  /** Transition duration (seconds) */
  duration: number;
  /** Shader identifier. Undefined when the transition is a CSS crossfade. */
  shader?: string;
  /** GSAP easing string (e.g. "power2.inOut") */
  ease: string;
  /** Scene id the transition starts from */
  fromScene: string;
  /** Scene id the transition ends on */
  toScene: string;
}

/**
 * The page's contract with the engine: `duration` sets the frame count, `seek(time)` must draw that time
 * deterministically, `media` lists what the engine extracts. The runtime sets the rest as it boots.
 */
export interface HfProtocol {
  colorGrading?: RuntimeColorGradingApi;
  onSwallowed?: (label: string, err: unknown) => void;
  seek?: (timeSeconds: number, options?: RuntimeSeekOptions) => void;
  duration?: number;
  /** Which input set the length; the producer reports it with the render. */
  lengthSource?: CompositionLengthSource;
  /** How a length that no timeline supplied was found: the render telemetry reads this. */
  durationSource?: {
    source: "authored" | "derived" | "unresolved";
    seconds: number | null;
    pendingClips: number;
  };
  /** Where each animation's FIRST cycle ends, latest wins, in seconds (root timeline, CSS and
   *  Lottie; never script-created WAAPI, media or the declared length); repeats may run past it.
   *  Null when unknown. Studio reads it. */
  animationEnd?: () => number | null;
  /** The window a clip occupies on the composition clock, its start references resolved as the renderer does;
   *  end is Infinity for the root. Null for an element with no timing. */
  clipWindow?: (el: Element) => { start: number; end: number } | null;
  /** Borrow an element's playback while the transport clock is paused, so the
   *  runtime's paused-side enforcement leaves it alone. Always release. */
  leasePausedMedia?: (el: HTMLMediaElement) => void;
  releasePausedMedia?: (el: HTMLMediaElement) => void;
  setPausedVideoFrameProvider?: (provider: PausedVideoFrameProvider | null) => void;
  /** Where Studio's loop wraps to while it plays, or null: the clips due there stay loaded. */
  setLoopStart?: (seconds: number | null) => void;
  /** Completed redraws of the page, a redraw at the same time included. */
  redraws?: number;
  /** Read-only level taps for the Studio meters: nothing exists until
   *  `start()`, and `stop()` removes every tap. Peaks are linear per channel. */
  audioMeter?: {
    start(): void;
    stop(): void;
    read(): {
      master: { l: number; r: number };
      groups: Record<string, { l: number; r: number }>;
    };
  };
  /** Declared-compute hold for setup no adapter can see (mesh building,
   * shader compiles). Runtime and player hold until every promise
   * registered here, under any key unique to your piece, resolves. */
  buildReady?: Record<string, PromiseLike<unknown>>;
  /** Media the engine pre-extracts and mixes (see {@link HfMediaElement}). */
  media?: HfMediaElement[];
  /** Shader transitions, populated by @hyperframes/shader-transitions. */
  transitions?: HfTransitionMeta[];
}

declare global {
  interface Window {
    __hf?: HfProtocol;
  }
}
