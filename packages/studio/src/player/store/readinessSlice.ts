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
  setTimelineReady: (ready: boolean) => void;
  markPreviewBooted: () => void;
  setPreviewFailed: (failed: boolean) => void;
  /** Play was asked for before the timeline was ready and starts once it is. Any start or stop
   *  (setIsPlaying) settles it; the preview's own load and reload leave it. */
  playWhenReady: boolean;
  setPlayWhenReady: (asked: boolean) => void;
  playLocked: boolean;
  setPlayLocked: (locked: boolean) => void;
  /** Sets timelineReady once the load's readiness inputs settle, or immediately
   *  if it is null. A wait a later call supersedes never wins the race.
   *  Waits for its load step first: it pauses and rewinds the preview, so a
   *  Play enabled before it would be undone. */
  requestTimelineReady: (load: PreviewLoad | null) => void;
  /** Called by the preview's load step for the load it ran on. */
  markPreviewLoadStep: (load: PreviewLoad) => void;
}

/** What a preview has loaded: its document, or a sealed preview's frame, whose document cannot be read. */
export type PreviewLoad = Document | HTMLIFrameElement;
const isDocument = (load: PreviewLoad): load is Document => load.nodeType === 9;

let timelineReadyGeneration = 0;
const loadStepDocs = new WeakSet<Document>();
/** A frame outlives its load, so these are forgotten whenever the preview starts over. */
let loadStepFrames = new WeakSet<HTMLIFrameElement>();
let awaitingLoadStep: { load: PreviewLoad; generation: number } | null = null;
const hasLoadStep = (load: PreviewLoad) =>
  isDocument(load) ? loadStepDocs.has(load) : loadStepFrames.has(load);

/** For a full timeline reset: bumps the generation so any requestTimelineReady
 * wait in flight can never resolve into what replaced it. */
export function resetPlaybackReadinessState(): Pick<
  PlaybackReadinessSlice,
  "timelineReady" | "previewBooted" | "previewFailed" | "playWhenReady"
> {
  timelineReadyGeneration++;
  loadStepFrames = new WeakSet();
  return { timelineReady: false, previewBooted: false, previewFailed: false, playWhenReady: false };
}

export function createPlaybackReadinessSlice(
  set: StoreApi<PlaybackReadinessSlice>["setState"],
): PlaybackReadinessSlice {
  const settle = (load: PreviewLoad, generation: number) => {
    const ready = () => {
      if (generation === timelineReadyGeneration) set({ timelineReady: true });
    };
    if (isDocument(load)) settleCompositionReadiness(load, ready);
    else ready();
  };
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
      if (ready) return set({ timelineReady: true });
      loadStepFrames = new WeakSet();
      set({ timelineReady: false, playWhenReady: false });
    },
    requestTimelineReady: (load) => {
      const generation = ++timelineReadyGeneration;
      if (!load) return set({ timelineReady: true });
      if (!hasLoadStep(load)) {
        awaitingLoadStep = { load, generation };
        return;
      }
      settle(load, generation);
    },
    markPreviewLoadStep: (load) => {
      if (isDocument(load)) loadStepDocs.add(load);
      else loadStepFrames.add(load);
      if (awaitingLoadStep?.load !== load) return;
      const { generation } = awaitingLoadStep;
      awaitingLoadStep = null;
      settle(load, generation);
    },
  };
}
