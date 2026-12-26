import { usePlayerStore } from "../player/store/playerStore";
import type { TimelineElement } from "../player/store/timelineElement";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import { parseRestoreSource, type RestoreFiles } from "../utils/gsapUndoRestore";
import { keepLength, removeIframeTimelineElements } from "./previewTimingPatch";

function holds(doc: Document, { domId, hfId }: TimelineElement): boolean {
  if (hfId) return doc.querySelector(`[data-hf-id="${CSS.escape(hfId)}"]`) !== null;
  return domId ? doc.getElementById(domId) !== null : false;
}

const elementCount = (doc: Document) => doc.getElementsByTagName("*").length;

function clipsTakenOut(previous: string, restored: string, clips: TimelineElement[]) {
  if (clips.length === 0) return [];
  // The file gets its data-hf-ids with an edit, so the one Undo gives back may lack some.
  const before = parseRestoreSource(ensureHfIds(previous));
  const after = parseRestoreSource(ensureHfIds(restored));
  const gone = clips.filter((clip) => holds(before, clip) && !holds(after, clip));
  // More clips than elements that left: a step that changed ids, whose clips stay.
  return gone.length > elementCount(before) - elementCount(after) ? [] : gone;
}

/** Left until the preview has reloaded, a click could pick a clip that is no longer in the film. */
export function removeUndoneClips(
  iframe: HTMLIFrameElement | null,
  activeCompPath: string | null,
  files: RestoreFiles | undefined,
): void {
  const { elements, selectedElementId, selectedElementIds, setElements } =
    usePlayerStore.getState();
  const fileOf = (clip: TimelineElement) => clip.sourceFile || activeCompPath || "index.html";
  const gone = Object.entries(files ?? {}).flatMap(([path, { previous, restored }]) =>
    clipsTakenOut(
      previous,
      restored,
      elements.filter((clip) => fileOf(clip) === path),
    ),
  );
  if (gone.length === 0) return;
  removeIframeTimelineElements(iframe, gone, activeCompPath, undefined, keepLength);
  // The selection first and in one step: its listeners look a deselected clip up in the timeline.
  const keys = new Set(gone.map((clip) => clip.key ?? clip.id));
  const kept = [...selectedElementIds].filter((key) => !keys.has(key));
  const primaryGone = selectedElementId !== null && keys.has(selectedElementId);
  if (primaryGone || kept.length < selectedElementIds.size)
    usePlayerStore.setState({
      selectedElementIds: new Set(kept),
      selectedElementId: primaryGone ? (kept[0] ?? null) : selectedElementId,
    });
  setElements(elements.filter((clip) => !gone.includes(clip)));
}
