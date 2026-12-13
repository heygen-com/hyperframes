import { isAudioClip } from "@hyperframes/parsers/timeline-lanes";
import type { LaneClip } from "./clipFacts";
import { CLIP_NODES } from "./runtime/clipNodes";
import { stableClipId } from "./runtime/clipTree";
import { createClipTiming, parseAuthoredTrack } from "./runtime/timeline";

/** The clips Studio draws as rows: root-level ones, plus those whose parent composition is not itself a clip. */
export function rootLevelClips<
  T extends { parentCompositionId: string | null; compositionId: string | null },
>(clips: readonly T[]): T[] {
  const clipCompositionIds = new Set(clips.map((clip) => clip.compositionId).filter(Boolean));
  return clips.filter(
    (clip) => !clip.parentCompositionId || !clipCompositionIds.has(clip.parentCompositionId),
  );
}

/** The rows `root`'s timeline draws, read from the page alone (no timeline registry, no media loaded), with the
 * runtime's own timing and tracks, in the shape `packLanes` takes. */
export function laneClipsOf(root: Element): LaneClip[] {
  const doc = root.ownerDocument;
  const { timingOf } = createClipTiming({ doc, timelineRegistry: {}, root });
  const clips = Array.from(doc.querySelectorAll(CLIP_NODES)).flatMap((node, index) => {
    const timing = timingOf(node);
    if (!timing) return [];
    return [
      {
        key: stableClipId(node) ?? timing.nodeCompositionId ?? `clip-${index}`,
        start: timing.start,
        duration: timing.duration,
        track: parseAuthoredTrack(node, index),
        audio: isAudioClip(timing.tag, node.getAttribute("src")),
        compositionId: timing.nodeCompositionId,
        parentCompositionId: timing.compositionContext.parentCompositionId,
      },
    ];
  });
  return rootLevelClips(clips).map(({ key, start, duration, track, audio }) => ({
    key,
    start,
    duration,
    track,
    audio,
  }));
}
