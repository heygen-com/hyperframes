import { usePlayerStore } from "../player/store/playerStore";
import type { TimelineElement } from "../player/store/timelineElement";
import { parseRestoreSource, type RestoreFiles } from "../utils/gsapUndoRestore";
import { removeIframeTimelineElements } from "./previewTimingPatch";

function holds(doc: Document, { domId, hfId }: TimelineElement): boolean {
  if (domId && doc.getElementById(domId)) return true;
  return hfId ? doc.querySelector(`[data-hf-id="${CSS.escape(hfId)}"]`) !== null : false;
}

const elementCount = (doc: Document) => doc.getElementsByTagName("*").length;

/** Undoing a duplicate, split, paste or added clip takes it out at once, as Delete does: left until the preview has
 *  reloaded, a click could pick a clip that is no longer in the film. */
export function removeUndoneClips(
  iframe: HTMLIFrameElement | null,
  activeCompPath: string | null,
  files: RestoreFiles | undefined,
): void {
  const { elements, selectedElementId, selectedElementIds, ...store } = usePlayerStore.getState();
  const gone = Object.entries(files ?? {}).flatMap(([path, { previous, restored }]) => {
    const clips = elements.filter(
      (clip) => (clip.sourceFile || activeCompPath || "index.html") === path,
    );
    if (clips.length === 0) return [];
    const [before, after] = [parseRestoreSource(previous), parseRestoreSource(restored)];
    // A step that only took an id back leaves the element, and may reload nothing.
    if (elementCount(after) >= elementCount(before)) return [];
    return clips.filter((clip) => holds(before, clip) && !holds(after, clip));
  });
  if (gone.length === 0) return;
  removeIframeTimelineElements(iframe, gone, activeCompPath);
  const keys = new Set(gone.map((clip) => clip.key ?? clip.id));
  store.setElements(elements.filter((clip) => !gone.includes(clip)));
  if (selectedElementId && keys.has(selectedElementId)) store.setSelectedElementId(null);
  const kept = [...selectedElementIds].filter((key) => !keys.has(key));
  if (kept.length < selectedElementIds.size) store.setSelectedElementIds(new Set(kept));
}
