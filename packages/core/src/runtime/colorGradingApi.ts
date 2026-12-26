// The color grading runtime's public surface, kept apart so a type import does not load the runtime.
import type { HfColorGradingTarget } from "../colorGrading";

export interface RuntimeColorGradingPreviewCandidate {
  id: string;
  grading: unknown;
}

export interface RuntimeColorGradingPreviewBatch {
  width: number;
  height: number;
  images: Array<{ id: string; dataUrl: string | null; error?: string }>;
}

export interface RuntimeColorGradingApi {
  refresh: () => number;
  redraw: (options?: { skipVideos?: boolean }) => number;
  flushDeferredVideos: () => number;
  redrawAnimated: () => number;
  holdSeekUntilDrawn: () => void;
  waitForActiveLuts: () => Promise<number>;
  setGrading: (
    target: HfColorGradingTarget | string | null | undefined,
    rawGrading: unknown,
  ) => boolean;
  setCompare: (
    target: HfColorGradingTarget | string | null | undefined,
    rawCompare: unknown,
  ) => boolean;
  setSourceVisibility: (target: Element, visible: boolean) => boolean;
  isGraded: (target: Element) => boolean;
  getStatus: (
    target: HfColorGradingTarget | string | null | undefined,
  ) => RuntimeColorGradingStatus;
  renderPreviews: (
    target: HfColorGradingTarget | string | null | undefined,
    candidates: readonly RuntimeColorGradingPreviewCandidate[],
    options?: { maxDimension?: number; useMediaTime?: boolean },
  ) => Promise<RuntimeColorGradingPreviewBatch | null>;
  startPreviewPlayback: (
    target: HfColorGradingTarget | string | null | undefined,
  ) => (() => void) | null;
  destroy: () => void;
}

export type RuntimeColorGradingStatus =
  | { state: "missing"; message: string }
  | { state: "inactive"; message: string }
  | { state: "pending"; message: string }
  | { state: "active"; message: string }
  | { state: "unavailable"; message: string };
