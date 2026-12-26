import { usePlayerStore } from "../player/store/playerStore";
import type { TimelineElement } from "../player/store/timelineElement";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import { parseRestoreSource, type RestoreFiles } from "../utils/gsapUndoRestore";

const keyOf = (clip: TimelineElement) => clip.key ?? clip.id;
const byHfId = (doc: Document, id: string | undefined) =>
  id ? doc.querySelector(`[data-hf-id="${CSS.escape(id)}"]`) : null;
const byId = (doc: Document, id: string | undefined) =>
  id ? [...doc.querySelectorAll(`[id="${CSS.escape(id)}"]`)] : [];

function isGone(before: Document, after: Document, { domId, hfId }: TimelineElement): boolean {
  const named = byId(before, domId).length;
  if (named !== 1 && !byHfId(before, hfId)) return false;
  if (named === 1 && byId(after, domId).length === 1) return false;
  const now = byHfId(after, hfId);
  // A copy can be saved with the data-hf-id its original gets again once the copy is undone.
  return !now || (now.id !== (domId ?? "") && byId(before, now.id).length > 0);
}

const elementCount = (doc: Document) => doc.getElementsByTagName("*").length;

function goneClips(previous: string, restored: string, clips: TimelineElement[]) {
  if (clips.length === 0) return [];
  const before = parseRestoreSource(previous);
  // The file gets its data-hf-ids with an edit, so the one Undo gives back may lack some.
  const after = parseRestoreSource(ensureHfIds(restored));
  const gone = clips.filter((clip) => isGone(before, after, clip));
  const elementsThatLeft = elementCount(before) - elementCount(after);
  return gone.length > elementsThatLeft ? [] : gone;
}

/** Left until the preview has reloaded, a click could pick a clip that is no longer in the film. */
export function removeUndoneClips(
  activeCompPath: string | null,
  files: RestoreFiles | undefined,
): void {
  const store = usePlayerStore.getState();
  const { elements, selectedElementId, selectedElementIds } = store;
  const fileOf = (clip: TimelineElement) => clip.sourceFile || activeCompPath || "index.html";
  const gone = Object.entries(files ?? {}).flatMap(([path, { previous, restored }]) =>
    goneClips(
      previous,
      restored,
      elements.filter((clip) => fileOf(clip) === path),
    ),
  );
  if (gone.length === 0) return;
  // The selection first: its listeners look a deselected clip up in the timeline.
  const left = elements.filter((clip) => !gone.includes(clip));
  const keys = new Set(gone.map(keyOf).filter((key) => !left.some((clip) => keyOf(clip) === key)));
  const kept = [...selectedElementIds].filter((key) => !keys.has(key));
  if (selectedElementId && keys.has(selectedElementId))
    store.setSelectedElementId(kept[0] ?? null, { preserveSet: true });
  if (kept.length < selectedElementIds.size) store.setSelectedElementIds(new Set(kept));
  store.setElements(left);
}
