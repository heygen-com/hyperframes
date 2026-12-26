import { useCallback, useRef } from "react";
import { useMountEffect } from "./useMountEffect";
import { pendingHistorySteps } from "../utils/pendingHistory";
import type { TimelineElement } from "../player";
import { usePlayerStore } from "../player";
import { toAuthoredStart } from "../player/store/timelineElement";
import type { DomEditSelection } from "../components/editor/domEditing";
import {
  type ClipboardPayload,
  type TimelineClipboardClip,
  insertAsSibling,
} from "../utils/clipboardPayload";
import { carryLook } from "../utils/clipboardLook";
import { placeUnderCompositionRoot, writtenTrackIndex } from "../utils/timelineAssetDrop";
import { extendRootDurationInSource } from "../utils/rootDuration";
import { saveProjectFilesWithHistory } from "../utils/studioFileHistory";
import { formatTimelineAttributeNumber } from "../player/components/timelineEditing";
import { findElementForSelection } from "../components/editor/domEditingElement";
import { findTimelineElementInDocument, readFileContent } from "./timelineEditingHelpers";
import { previewFrameOpaque, readPreviewDocumentCopy } from "../player/lib/previewChannel";
import { buildTimelineElementKey } from "../player/lib/timelineElementHelpers";
import { timeRangesOverlap } from "../player/components/timelineCollision";
import {
  type MarkedMarkup,
  parseSavedSource,
  readSavedMarkup,
  savedMarkupElseLive,
} from "../utils/authoredSource";
import { serializeStudioFileMutations } from "../utils/studioFileMutationCoordinator";
import { copiedFile, idsInFile, prepareCopy, refuseAddedMarkup } from "../utils/clipboardMarkup";
import { knownCompositionFile } from "../components/editor/domEditingDom";
import type { RecordEditInput } from "../utils/studioFileHistory";
import {
  flushStudioPendingEdits,
  inCapturedStudioEdit,
  inStudioEdit,
  openStudioEdit,
  openTrackedStudioEdit,
} from "../utils/studioPendingEdits";

function copySnapshot() {
  return { earlierSaves: flushStudioPendingEdits({ onlyCurrent: true }) };
}

type InPlace = { inPlace?: boolean };

const pasteStart = (
  payload: Extract<ClipboardPayload, { kind: "timeline-clip" }>,
  targetPath: string,
  playhead: number,
  options?: InPlace,
) =>
  options?.inPlace && payload.copiedInComposition === targetPath
    ? Math.min(...payload.clips.map((clip) => clip.start))
    : playhead;

const pasteWords = (payload: ClipboardPayload) =>
  payload.kind === "timeline-clip"
    ? {
        label: clipLabel("Paste", payload.clips.length),
        toast: clipToast("Pasted", payload.clips.length),
      }
    : { label: "Paste element", toast: "Pasted element" };

export interface UseClipboardOptions {
  projectId: string | null;
  activeCompPath: string | null;
  domEditSelectionRef: React.MutableRefObject<DomEditSelection | null>;
  showToast: (message: string, tone?: "error" | "info") => void;
  writeProjectFile: (path: string, content: string) => Promise<void>;
  recordEdit: (input: RecordEditInput) => Promise<void>;
  reloadPreview: () => void;
  handleTimelineElementsDelete: (elements: TimelineElement[]) => Promise<void>;
  handleDomEditElementDelete: (selection: DomEditSelection) => Promise<void>;
  previewIframeRef: React.MutableRefObject<HTMLIFrameElement | null>;
}

/** What a copy/cut/duplicate acts on: the multi-selection when active, else the primary selection. */
function getSelectedElements(): TimelineElement[] {
  const { selectedElementId, selectedElementIds, elements } = usePlayerStore.getState();
  if (!selectedElementId) return [];
  const ids = selectedElementIds.size > 1 ? selectedElementIds : new Set([selectedElementId]);
  return elements.filter((el) => ids.has(el.key ?? el.id));
}

function elementKey(domId: string, sourceFile: string): string {
  return buildTimelineElementKey({ id: domId, fallbackIndex: 0, domId, sourceFile });
}

/** "Paste clip" / "Paste clips" — the edit-history label, no count shown. */
function clipLabel(verb: string, clipCount: number): string {
  return `${verb} ${clipCount > 1 ? "clips" : "clip"}`;
}

/** "Pasted clip" / "Pasted 3 clips" — the toast message, count shown once plural. */
function clipToast(verbPast: string, clipCount: number): string {
  return clipCount > 1 ? `${verbPast} ${clipCount} clips` : `${verbPast} clip`;
}

/** A sealed frame's document is read off a copy of it, so it comes later. */
function inPreviewDocument<T>(
  iframe: HTMLIFrameElement | null,
  find: (doc: Document | null) => T,
): T | Promise<T> {
  if (iframe && previewFrameOpaque(iframe)) return readPreviewDocumentCopy(iframe, find);
  let doc: Document | null = null;
  try {
    doc = iframe?.contentDocument ?? null;
  } catch {
    doc = null;
  }
  return find(doc);
}

type CopyTarget<T> = T | { refused: string } | null;
const refusal = (target: unknown): target is { refused: string } =>
  typeof target === "object" && target !== null && "refused" in target;

type Toast = (message: string, tone?: "error" | "info") => void;

function foundOrToast<T>(found: CopyTarget<T>, showToast: Toast): T | null {
  if (!refusal(found)) return found;
  showToast(found.refused, "info");
  return null;
}

/** A miss found now toasts and copies nothing; a sealed frame's arrives later, as the copy's error. */
function copyFound<T>(
  found: CopyTarget<T> | Promise<CopyTarget<T>>,
  copy: (target: T) => Promise<ClipboardPayload>,
  showToast: Toast,
): Promise<ClipboardPayload> | null {
  if (found instanceof Promise)
    return found.then((target) => {
      if (target === null) throw new Error("Nothing selected to copy.");
      if (refusal(target)) throw new Error(target.refused);
      return copy(target);
    });
  const target = foundOrToast(found, showToast);
  return target === null ? null : copy(target);
}

export interface PlacedClip {
  track: number;
  start: number;
  duration: number;
}

function tracksOverlap(a: PlacedClip, b: PlacedClip): boolean {
  return (
    a.track === b.track &&
    timeRangesOverlap(a.start, a.start + a.duration, b.start, b.start + b.duration)
  );
}

/** CapCut: keeps the preferred track if free at the new time, else the next
 *  unused track index. Exported so placement is tested with values directly. */
export function resolveFreeTrack(preferred: PlacedClip, taken: readonly PlacedClip[]): number {
  if (!taken.some((t) => tracksOverlap(preferred, t))) return preferred.track;
  const maxTrack = taken.reduce((max, t) => Math.max(max, t.track), preferred.track);
  return maxTrack + 1;
}

export function pasteElementHtml(
  content: string,
  payload: { html: string; readFrom?: string | null },
  fromThisFile = false,
  writeTo: string | null = null,
): string {
  const taken = idsInFile(content);
  const copy = prepareCopy(payload.html, taken.hfIds, taken.ids);
  const fromItsFile = fromThisFile && !!payload.readFrom && payload.readFrom === writeTo;
  const inserted = insertAsSibling(
    content,
    copy.html,
    (fromItsFile && copy.originalHfId) || undefined,
  );
  const result = fromThisFile ? carryLook(inserted, copy.renames, 0) : inserted;
  refuseAddedMarkup(content, result, [{ html: copy.html, readFrom: payload.readFrom }], writeTo);
  return result;
}

/** Shared insertion path for paste and duplicate, anchored at the playhead or the selection's end. Returns the
 *  final ids so the caller can select what it placed; the root's data-duration grows to the furthest end, since a
 *  clip past it never plays or exports. `fromThisFile`: the clips came from `content`, so a renamed copy takes its
 *  original's look. */
export function pasteTimelineClips(
  content: string,
  clips: readonly TimelineClipboardClip[],
  anchorTime: number,
  liveElements: readonly TimelineElement[],
  fromThisFile = false,
  writeTo: string | null = null,
): { content: string; ids: string[]; requiredEnd: number } {
  const groupMinStart = Math.min(...clips.map((c) => c.start));
  const taken: PlacedClip[] = liveElements.map((el) => ({
    track: writtenTrackIndex(el.authoredTrack ?? el.track),
    start: el.start,
    duration: el.duration,
  }));
  const { hfIds: takenHfIds, ids: takenIds } = idsInFile(content);
  let requiredEnd = 0;
  const placed = clips.map((clip) => {
    const newStart = anchorTime + (clip.start - groupMinStart);
    const newTrack = resolveFreeTrack(
      { track: writtenTrackIndex(clip.track), start: newStart, duration: clip.duration },
      taken,
    );
    taken.push({ track: newTrack, start: newStart, duration: clip.duration });
    requiredEnd = Math.max(requiredEnd, newStart + clip.duration);
    let authoredStart = clip.start;
    // Only the root moves: nested clips keep their own timing and track.
    const copy = prepareCopy(clip.html, takenHfIds, takenIds, (root) => {
      const authored = Number(root.getAttribute("data-start"));
      if (root.hasAttribute("data-start") && Number.isFinite(authored)) authoredStart = authored;
      if (root.hasAttribute("data-start"))
        root.setAttribute("data-start", formatTimelineAttributeNumber(newStart));
      if (root.hasAttribute("data-track-index"))
        root.setAttribute("data-track-index", String(newTrack));
    });
    return { copy, readFrom: clip.readFrom, delta: newStart - authoredStart };
  });
  const base = extendRootDurationInSource(content, requiredEnd);
  let result = base;
  const written = placed.map(({ copy, readFrom, delta }) => {
    const { insertAt, written: html } = placeUnderCompositionRoot(result, copy.html);
    result = result.slice(0, insertAt) + html + result.slice(insertAt);
    if (fromThisFile) result = carryLook(result, copy.renames, delta);
    return { html, readFrom };
  });
  refuseAddedMarkup(base, result, written, writeTo);
  const ids = placed.flatMap(({ copy }) => copy.root.getAttribute("id") ?? []);
  return { content: result, ids, requiredEnd };
}

function useClipboardView(projectId: string | null, activeCompPath: string | null) {
  const view = useRef({ projectId, activeCompPath, mounted: true });
  if (view.current.projectId !== projectId || view.current.activeCompPath !== activeCompPath)
    view.current = { projectId, activeCompPath, mounted: true };
  useMountEffect(() => {
    view.current.mounted = true;
    return () => {
      view.current.mounted = false;
    };
  });
  return view;
}

export function useClipboard({
  projectId,
  activeCompPath,
  domEditSelectionRef,
  showToast,
  writeProjectFile,
  recordEdit,
  reloadPreview,
  handleTimelineElementsDelete,
  handleDomEditElementDelete,
  previewIframeRef,
}: UseClipboardOptions) {
  const clipboardRef = useRef<Promise<ClipboardPayload | null> | null>(null);
  const view = useClipboardView(projectId, activeCompPath);

  // After the saves begun before the key press, so a copy right after an edit takes the edit.
  const readSaved = useCallback(
    async (path: string, pid: string | null, earlierSaves: Promise<unknown>): Promise<string> => {
      if (!pid) throw new Error("No project is open.");
      await earlierSaves;
      return serializeStudioFileMutations(writeProjectFile, [path], () =>
        readFileContent(pid, path),
      );
    },
    [writeProjectFile],
  );

  // The composition-aware lookup every timeline editor uses, which can address a composition-instance clip's root.
  const findSelectedClips = useCallback(
    (
      selected: TimelineElement[],
      doc: Document | null,
    ): CopyTarget<{ elements: TimelineElement[]; lives: Element[] }> => {
      if (selected.length === 0) return null;
      const lives: Element[] = [];
      for (const element of selected) {
        const live = doc && findTimelineElementInDocument(doc, element, activeCompPath);
        if (!live) return { refused: `Unable to copy "${element.label ?? element.id}".` };
        lives.push(live);
      }
      return { elements: selected, lives };
    },
    [activeCompPath],
  );

  const readClips = useCallback(
    async (
      targets: { elements: TimelineElement[]; lives: Element[] },
      pid: string | null,
      earlierSaves: Promise<unknown>,
    ): Promise<TimelineClipboardClip[]> => {
      const paths = targets.elements.map((el) => copiedFile(el.sourceFile, activeCompPath));
      const markup = await readSavedMarkup(
        (path) => readSaved(path, pid, earlierSaves),
        paths,
        targets.lives,
      );
      return targets.elements.map((element, index) => ({
        ...(markup[index] as MarkedMarkup),
        start: element.start,
        duration: element.duration,
        // authoredTrack: `track` can be a display lane, which would re-target the wrong authored track.
        track: element.authoredTrack ?? element.track,
      }));
    },
    [activeCompPath, readSaved],
  );

  // The gesture's selection and project, taken before a sealed frame's read: the person can move on meanwhile.
  const copyTimelineSelection = useCallback((): Promise<ClipboardPayload> | null => {
    const selected = getSelectedElements();
    const pid = view.current.projectId;
    const { earlierSaves } = openStudioEdit(copySnapshot);
    const read = inCapturedStudioEdit(readClips);
    const found = inPreviewDocument(previewIframeRef.current, (doc) =>
      findSelectedClips(selected, doc),
    );
    const copy = (targets: { elements: TimelineElement[]; lives: Element[] }) => {
      return read(targets, pid, earlierSaves).then((clips): ClipboardPayload => {
        showToast(clips.length > 1 ? `Copied ${clips.length} clips` : "Copied clip", "info");
        return {
          kind: "timeline-clip",
          clips,
          sourceFile: copiedFile(targets.elements[0]?.sourceFile, activeCompPath),
          projectId: pid ?? undefined,
          copiedInComposition: activeCompPath || "index.html",
        };
      });
    };
    return copyFound(found, copy, showToast);
  }, [activeCompPath, findSelectedClips, previewIframeRef, readClips, showToast, view]);

  const copyDomSelection = useCallback(
    (domSelection: DomEditSelection): Promise<ClipboardPayload> | null => {
      const pid = view.current.projectId;
      const { earlierSaves } = openStudioEdit(copySnapshot);
      const read = inCapturedStudioEdit(readSaved);
      const found = inPreviewDocument(previewIframeRef.current, (doc) => {
        const live = doc && findElementForSelection(doc, domSelection, activeCompPath);
        return live ?? { refused: "Unable to copy this element." };
      });
      const copy = async (live: Element): Promise<ClipboardPayload> => {
        const sourceFile = copiedFile(domSelection.sourceFile, activeCompPath);
        const content = await read(sourceFile, pid, earlierSaves);
        showToast("Copied element", "info");
        return {
          kind: "dom-element",
          ...savedMarkupElseLive(parseSavedSource(content), live, sourceFile),
          sourceFile,
          projectId: pid ?? undefined,
        };
      };
      return copyFound(found, copy, showToast);
    },
    [activeCompPath, previewIframeRef, readSaved, showToast, view],
  );

  // Targets are found now and only the file read is pending; a failed copy leaves the clipboard as it was.
  const copyToClipboard = useCallback((): Promise<ClipboardPayload | null> | null => {
    const domSelection = domEditSelectionRef.current;
    let pending: Promise<ClipboardPayload> | null;
    if (usePlayerStore.getState().selectedElementId) pending = copyTimelineSelection();
    else if (domSelection) pending = copyDomSelection(domSelection);
    else {
      showToast("Nothing selected to copy.", "info");
      return null;
    }
    if (!pending) return null;
    const own = pending.catch((error: unknown) => {
      showToast(error instanceof Error ? error.message : "Failed to copy", "error");
      return null;
    });
    const previous = clipboardRef.current;
    const settled = own.then((payload) => payload ?? previous);
    clipboardRef.current = settled;
    void settled.then((payload) => {
      if (!payload && clipboardRef.current === settled) clipboardRef.current = null;
    });
    return own;
  }, [copyDomSelection, copyTimelineSelection, domEditSelectionRef, showToast]);

  const handleCopy = useCallback((): boolean => copyToClipboard() !== null, [copyToClipboard]);

  // Two independent paste modes (timeline clip vs DOM element) behind one guarded save.
  // fallow-ignore-next-line complexity
  const handlePaste = useCallback(
    (options?: InPlace) =>
      openTrackedStudioEdit(async (editIds) => {
        const payload = await clipboardRef.current;
        if (!payload) {
          showToast("Nothing to paste.", "info");
          return;
        }
        const pid = view.current.projectId;
        if (!pid) return;

        const targetPath = activeCompPath || "index.html";
        try {
          let pastedIds: string[] = [];
          const fromThisFile = payload.sourceFile === targetPath && payload.projectId === pid;
          const writeTo = payload.projectId === pid ? targetPath : null;
          const paste = (originalContent: string) => {
            if (payload.kind !== "timeline-clip")
              return pasteElementHtml(originalContent, payload, fromThisFile, writeTo);
            const { currentTime, elements } = usePlayerStore.getState();
            const pasted = pasteTimelineClips(
              originalContent,
              payload.clips,
              pasteStart(payload, targetPath, currentTime, options),
              elements,
              fromThisFile,
              writeTo,
            );
            pastedIds = pasted.ids;
            return pasted.content;
          };

          const { label, toast } = pasteWords(payload);

          await saveProjectFilesWithHistory({
            projectId: pid,
            label,
            files: { [targetPath]: paste },
            readFile: (path) => readFileContent(pid, path),
            writeFile: writeProjectFile,
            recordEdit,
            editIds,
          });

          // Select before the reload, so the reloaded store lands on the pasted ids.
          if (pastedIds.length > 0) {
            usePlayerStore
              .getState()
              .setSelection(pastedIds.map((id) => elementKey(id, targetPath)));
          }
          reloadPreview();
          showToast(toast, "info");
        } catch (error) {
          const message = error instanceof Error ? error.message : "Failed to paste";
          showToast(message);
        }
      }),
    [activeCompPath, recordEdit, reloadPreview, showToast, view, writeProjectFile],
  );

  // Leaves the clipboard alone, so a pending copy survives a Cmd+D.
  const handleDuplicate = useCallback(
    async (options?: InPlace): Promise<boolean> => {
      const origin = view.current;
      const pid = origin.projectId;
      const stillHere = () => origin === view.current && origin.mounted;
      // Undo drains pending edits. Registering Duplicate before it finishes would make them wait on each other.
      const history = pendingHistorySteps(writeProjectFile);
      if (history) await history;
      if (!pid || !stillHere()) return false;
      return openTrackedStudioEdit(async (editIds) => {
        const earlierSaves = flushStudioPendingEdits({ onlyCurrent: true });
        const read = inCapturedStudioEdit(readClips);
        const selected = getSelectedElements();
        if (!selected.length) return false;
        const found = await inPreviewDocument(previewIframeRef.current, (doc) =>
          findSelectedClips(selected, doc),
        );
        const targets = foundOrToast(found, showToast);
        if (!targets || !stillHere()) return false;

        const { elements } = targets;
        const pathOf = (el: TimelineElement) => knownCompositionFile(el.sourceFile, activeCompPath);
        // The copy lands in targetPath's own clock, so anchor and lane check are local to it.
        const anchorTime = toAuthoredStart(
          elements[0]!,
          options?.inPlace
            ? Math.min(...elements.map((el) => el.start))
            : Math.max(...elements.map((el) => el.start + el.duration)),
        );

        try {
          const clips = await read(targets, pid, earlierSaves);
          const targetPath = copiedFile(elements[0]!.sourceFile, activeCompPath);
          let ids: string[] = [];
          const duplicate = (originalContent: string) => {
            const liveElements = usePlayerStore
              .getState()
              .elements.filter((el) => pathOf(el) === targetPath)
              .map((el) => ({ ...el, start: toAuthoredStart(el, el.start) }));
            const pasted = pasteTimelineClips(
              originalContent,
              clips,
              anchorTime,
              liveElements,
              true,
              targetPath,
            );
            ids = pasted.ids;
            return pasted.content;
          };

          await saveProjectFilesWithHistory({
            projectId: pid,
            label: clipLabel("Duplicate", clips.length),
            files: { [targetPath]: duplicate },
            readFile: (path) => readFileContent(pid, path),
            writeFile: writeProjectFile,
            recordEdit,
            editIds,
          });

          // The duplicate becomes the selection, as a paste does.
          if (ids.length > 0) {
            usePlayerStore.getState().setSelection(ids.map((id) => elementKey(id, targetPath)));
          }
          reloadPreview();
          showToast(clipToast("Duplicated", clips.length), "info");
          return true;
        } catch (error) {
          const message = error instanceof Error ? error.message : "Failed to duplicate";
          showToast(message);
          return false;
        }
      });
    },
    [
      activeCompPath,
      findSelectedClips,
      previewIframeRef,
      readClips,
      recordEdit,
      reloadPreview,
      showToast,
      view,
      writeProjectFile,
    ],
  );

  const handleCut = useCallback(
    (): Promise<boolean> =>
      openTrackedStudioEdit(async (editIds) => {
        const selected = getSelectedElements();
        const domSelection = domEditSelectionRef.current;
        const pid = view.current.projectId;
        const copied = copyToClipboard();
        if (!copied || !(await copied) || view.current.projectId !== pid) return false;

        if (selected.length > 0) {
          // One batched delete, so a multi-clip Cmd+X is one undo step.
          await inStudioEdit(editIds, () => handleTimelineElementsDelete(selected));
          return true;
        }

        if (domSelection) {
          await inStudioEdit(editIds, () => handleDomEditElementDelete(domSelection));
          return true;
        }
        return true;
      }),
    [
      copyToClipboard,
      domEditSelectionRef,
      handleTimelineElementsDelete,
      handleDomEditElementDelete,
      view,
    ],
  );

  const canPaste = useCallback(() => clipboardRef.current !== null, []);

  return { handleCopy, handlePaste, handleCut, handleDuplicate, canPaste };
}
