import { usePlayerStore } from "../player/store/playerStore";
import type { TimelineElement } from "../player/store/timelineElement";
import { parseRestoreSource, stamped, type RestoreFiles } from "../utils/gsapUndoRestore";
import { captureDurationRollback, removeIframeTimelineElements } from "./previewTimingPatch";

function holds(doc: Document, { domId, hfId }: TimelineElement): boolean {
  if (domId && doc.getElementById(domId)) return true;
  return hfId ? doc.querySelector(`[data-hf-id="${CSS.escape(hfId)}"]`) !== null : false;
}

const elementCount = (doc: Document) => doc.getElementsByTagName("*").length;

function clipsTakenOut(previous: string, restored: string, clips: TimelineElement[]) {
  if (clips.length === 0) return [];
  // The page before its first edit has no data-hf-id, and Undo gives that page back.
  const before = parseRestoreSource(stamped(previous));
  const after = parseRestoreSource(stamped(restored));
  const gone = clips.filter((clip) => holds(before, clip) && !holds(after, clip));
  // More clips than elements that left: a step that changed ids, whose clips stay.
  return gone.length > elementCount(before) - elementCount(after) ? [] : gone;
}

/** Undoing a duplicate, split, paste or added clip takes it out at once, as Delete does: left until the preview has
 *  reloaded, a click could pick a clip that is no longer in the film. */
export function removeUndoneClips(
  iframe: HTMLIFrameElement | null,
  activeCompPath: string | null,
  files: RestoreFiles | undefined,
): void {
  const { elements, selectedElementId, selectedElementIds, ...store } = usePlayerStore.getState();
  const fileOf = (clip: TimelineElement) => clip.sourceFile || activeCompPath || "index.html";
  const gone = Object.entries(files ?? {}).flatMap(([path, { previous, restored }]) =>
    clipsTakenOut(
      previous,
      restored,
      elements.filter((clip) => fileOf(clip) === path),
    ),
  );
  if (gone.length === 0) return;
  // The removal sets the film's length to its last clip's end; the restored file says it on reload.
  const keepDuration = captureDurationRollback(iframe);
  removeIframeTimelineElements(iframe, gone, activeCompPath);
  keepDuration();
  // The selection first: its listeners look a deselected clip up in the timeline.
  const keys = new Set(gone.map((clip) => clip.key ?? clip.id));
  if (selectedElementId && keys.has(selectedElementId)) store.setSelectedElementId(null);
  const kept = [...selectedElementIds].filter((key) => !keys.has(key));
  if (kept.length < selectedElementIds.size) store.setSelectedElementIds(new Set(kept));
  store.setElements(elements.filter((clip) => !gone.includes(clip)));
}
