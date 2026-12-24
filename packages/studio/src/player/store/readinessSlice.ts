/** Gates `timelineReady` on the composition's declared readiness inputs
 * (media, compute, and the paint-and-idle default) instead of just a known
 * duration. The generation counter is module-scope, not store state: it
 * guards an in-flight settlement, not something a component reads, so
 * bumping it shouldn't trigger a render. */
import type { StoreApi } from "zustand";
import { settleCompositionReadiness } from "@hyperframes/core/composition-readiness";

export interface PlaybackReadinessSlice {
  timelineReady: boolean;
  /** Latched when the project's first preview shows its first frame (or fails), kept through edit
   *  reloads, so work that must not compete with the boot waits for it once. */
  previewBooted: boolean;
  previewFailed: boolean;
  /** Not ready also means stopped: the page that played is no longer the film's. */
  setTimelineReady: (ready: boolean) => void;
  markPreviewBooted: () => void;
  setPreviewFailed: (failed: boolean) => void;
  /** Play asked for before the timeline was ready. Any start or stop (setIsPlaying) settles it. */
  playWhenReady: boolean;
  setPlayWhenReady: (asked: boolean) => void;
  playLocked: boolean;
  setPlayLocked: (locked: boolean) => void;
  /** Sets timelineReady once doc's readiness inputs settle, or immediately
   *  if doc is null. A wait a later call supersedes never wins the race.
   *  Waits for doc's load step first: it pauses and rewinds the preview, so a
   *  Play enabled before it would be undone. */
  requestTimelineReady: (doc: Document | null) => void;
  /** Called by the preview's load step for the document it ran on. */
  markPreviewLoadStep: (doc: Document) => void;
}

let timelineReadyGeneration = 0;
const loadStepDocs = new WeakSet<Document>();
let awaitingLoadStep: { doc: Document; generation: number } | null = null;

/** For a full timeline reset: bumps the generation so any requestTimelineReady
 * wait in flight can never resolve into what replaced it. */
export function resetPlaybackReadinessState(): Pick<
  PlaybackReadinessSlice,
  "timelineReady" | "previewBooted" | "previewFailed" | "playWhenReady"
> {
  timelineReadyGeneration++;
  return { timelineReady: false, previewBooted: false, previewFailed: false, playWhenReady: false };
}

export function createPlaybackReadinessSlice(
  set: StoreApi<PlaybackReadinessSlice & { isPlaying: boolean }>["setState"],
): PlaybackReadinessSlice {
  const settle = (doc: Document, generation: number) =>
    settleCompositionReadiness(doc, () => {
      if (generation === timelineReadyGeneration) set({ timelineReady: true });
    });
  return {
    timelineReady: false,
    previewBooted: false,
    previewFailed: false,
    markPreviewBooted: () => set({ previewBooted: true }),
    setPreviewFailed: (failed) =>
      set(failed ? { previewFailed: true, playWhenReady: false } : { previewFailed: false }),
    playWhenReady: false,
    setPlayWhenReady: (asked) => set({ playWhenReady: asked }),
    playLocked: false,
    setPlayLocked: (locked) =>
      set(locked ? { playLocked: true, playWhenReady: false } : { playLocked: false }),
    setTimelineReady: (ready) => {
      timelineReadyGeneration++;
      set(
        ready
          ? { timelineReady: true }
          : { timelineReady: false, isPlaying: false, playWhenReady: false },
      );
    },
    requestTimelineReady: (doc) => {
      const generation = ++timelineReadyGeneration;
      if (!doc) return set({ timelineReady: true });
      if (!loadStepDocs.has(doc)) {
        awaitingLoadStep = { doc, generation };
        return;
      }
      settle(doc, generation);
    },
    markPreviewLoadStep: (doc) => {
      loadStepDocs.add(doc);
      if (awaitingLoadStep?.doc !== doc) return;
      const { generation } = awaitingLoadStep;
      awaitingLoadStep = null;
      settle(doc, generation);
    },
  };
}
