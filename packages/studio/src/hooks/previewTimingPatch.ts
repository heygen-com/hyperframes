import { HF_AUDIO_AUTOMATION_ATTR } from "@hyperframes/core/audio-automation";
import {
  applyAuthoredTiming,
  isRemovableNode,
  RUNTIME_STAMPED_ATTR,
} from "@hyperframes/core/studio-preview-mark";
import { type TimelineElement, usePlayerStore } from "../player/store/playerStore";
import {
  formatTimelineAttributeNumber,
  formatTimelineMediaOffset,
} from "../player/components/timelineEditing";
import { trimmedAutomation } from "../player/components/timelineGroupEditing";
import {
  furthestClipEndFromDocument,
  playbackStartAttributeForElement,
} from "../player/lib/timelineElementHelpers";
import { toAuthoredStart } from "../player/store/timelineElement";
import {
  readPreviewDocumentCopy,
  previewFrameOpaque,
  previewRequest,
  samePreviewLoad,
  shownPreviewFrame,
} from "../player/lib/previewChannel";
import { editPreviewElement, queryPreviewElements } from "../player/lib/previewElements";
import {
  currentLoadHandle,
  findPreviewElementForSelection,
  findPreviewElementForTimelineElement,
} from "../components/editor/previewSelection";
import { patchDocumentRootDuration } from "./timelineEditingGsap";
import { extendRootDurationIfNeeded, findTimelineElementInIframe } from "./timelineEditingHelpers";
import { inOrder, noteTimingPatch, writesWaiting } from "./sealedTimingQueue";

export function patchIframeDomTiming(
  iframe: HTMLIFrameElement | null,
  element: TimelineElement,
  attrs: Array<[string, string]>,
  activeCompositionPath: string | null = null,
): void {
  if (iframe && previewFrameOpaque(iframe)) {
    inOrder(iframe, async () =>
      noteTimingPatch(
        iframe,
        await patchSealedTiming(iframe, element, attrs, activeCompositionPath),
      ),
    );
    return;
  }
  try {
    const el = findTimelineElementInIframe(iframe, element, activeCompositionPath);
    if (iframe) noteTimingPatch(iframe, el !== null);
    if (!el) return;
    applyAuthoredTiming(el, attrs);
  } catch {
    if (iframe) noteTimingPatch(iframe, false);
    // Cross-origin or mid-navigation — file save is enqueued; iframe patch is best-effort.
  }
}

type TrimTiming = Pick<TimelineElement, "start" | "duration" | "playbackStart">;

export function patchIframeTrim(
  iframe: HTMLIFrameElement | null,
  element: TimelineElement,
  trim: TrimTiming,
  activeCompositionPath: string | null,
): () => void {
  const show = ({
    start,
    duration,
    playbackStart,
    automation,
  }: TrimTiming & { automation?: string }) => {
    const attrs: Array<[string, string]> = [
      ["data-start", formatTimelineAttributeNumber(toAuthoredStart(element, start))],
      ["data-duration", formatTimelineAttributeNumber(duration)],
    ];
    if (playbackStart != null)
      attrs.push([
        playbackStartAttributeForElement(element),
        formatTimelineMediaOffset(playbackStart),
      ]);
    if (automation) attrs.push([HF_AUDIO_AUTOMATION_ATTR, automation]);
    patchIframeDomTiming(iframe, element, attrs, activeCompositionPath);
  };
  show({ ...trim, automation: trimmedAutomation(element, trim.start) });
  return function undoTrim() {
    const key = element.key ?? element.id;
    const now = usePlayerStore.getState().elements.find((el) => (el.key ?? el.id) === key);
    const trimmedSince = now !== undefined && now.duration !== trim.duration;
    if (trimmedSince) return;
    const movedSince = now !== undefined && now.start !== trim.start;
    const start = movedSince ? now.start : element.start;
    const playbackStart = trim.playbackStart == null ? undefined : (element.playbackStart ?? 0);
    show({ start, duration: element.duration, playbackStart, automation: element.automation });
  };
}

export function findSealedTimelineElement(
  iframe: HTMLIFrameElement,
  element: TimelineElement,
  activeCompositionPath: string | null,
) {
  if (element.kind === "composition" && element.compositionSrc)
    return findPreviewElementForTimelineElement(iframe, element, {
      activeCompositionPath,
      isMasterView: true,
    });
  return findPreviewElementForSelection(
    iframe,
    {
      hfId: element.hfId,
      id: element.domId,
      selector: element.selector,
      selectorIndex: element.selectorIndex,
      sourceFile: element.sourceFile || activeCompositionPath || "index.html",
    },
    activeCompositionPath,
  );
}

async function patchSealedTiming(
  iframe: HTMLIFrameElement,
  element: TimelineElement,
  attrs: Array<[string, string]>,
  activeCompositionPath: string | null,
): Promise<boolean> {
  const found = await findSealedTimelineElement(iframe, element, activeCompositionPath);
  if (!found) return false;
  const attributes: Array<[string, string | null]> = [...attrs, [RUNTIME_STAMPED_ATTR, null]];
  return editPreviewElement(iframe, found.handle, { attributes }).drawn;
}

const frameRemovedHandles = new WeakMap<HTMLIFrameElement, Set<string>>();

export function noteFrameRemovedHandles(
  iframe: HTMLIFrameElement | null,
  handles: readonly string[],
): void {
  if (!iframe || !handles.length) return;
  const shown = shownPreviewFrame(iframe);
  const held = frameRemovedHandles.get(shown) ?? new Set<string>();
  for (const handle of handles) held.add(handle);
  frameRemovedHandles.set(shown, held);
}

function consumeFrameRemovedHandles(
  iframe: HTMLIFrameElement,
  handles: readonly string[],
): boolean {
  const held = frameRemovedHandles.get(iframe);
  if (!held || !handles.length || !handles.every((handle) => held.has(handle))) return false;
  for (const handle of handles) held.delete(handle);
  return true;
}

function editsActiveFile(element: TimelineElement, path: string | null) {
  return !element.sourceFile || element.sourceFile === (path || "index.html");
}

function syncAfterRemoval(
  iframe: HTMLIFrameElement | null,
  removed: TimelineElement[],
  activeCompositionPath: string | null,
): Promise<void> {
  if (!removed.some((element) => editsActiveFile(element, activeCompositionPath)))
    return Promise.resolve();
  return syncPreviewDurationNow(iframe);
}

export function removeIframeTimelineElements(
  given: HTMLIFrameElement | null,
  elements: TimelineElement[],
  activeCompositionPath: string | null = null,
  selectedElements: ReadonlyMap<TimelineElement, Element> = new Map(),
): void {
  const iframe = given && shownPreviewFrame(given);
  if (given && iframe && previewFrameOpaque(iframe)) {
    const handles = elements.map((element) => {
      const selected = selectedElements.get(element);
      return selected && currentLoadHandle(iframe, selected);
    });
    const known = handles.length > 0 && handles.every((handle) => handle !== undefined);
    if (known && consumeFrameRemovedHandles(iframe, handles)) {
      inOrder(iframe, () => syncAfterRemoval(iframe, elements, activeCompositionPath));
      return;
    }
    if (writesWaiting(iframe) || !known) {
      inOrder(iframe, () => removeSealedElements(iframe, elements, activeCompositionPath));
      return;
    }
    const sameLoad = samePreviewLoad(iframe);
    const removed = previewRequest(iframe, "remove-elements", { handles });
    inOrder(iframe, async () => {
      const answer = await removed;
      const allRemoved = answer?.removed === handles.length;
      if (!allRemoved || !sameLoad() || shownPreviewFrame(given) !== iframe)
        return removeSealedElements(given, elements, activeCompositionPath, true);
      await syncAfterRemoval(iframe, elements, activeCompositionPath);
    });
    return;
  }
  const removed: TimelineElement[] = [];
  for (const element of elements) {
    const el = findTimelineElementInIframe(iframe, element, activeCompositionPath);
    if (!isRemovableNode(el)) continue;
    el.remove();
    removed.push(element);
  }
  void syncAfterRemoval(iframe, removed, activeCompositionPath);
}

async function removeSealedElements(
  given: HTMLIFrameElement,
  elements: TimelineElement[],
  activeCompositionPath: string | null,
  retried = false,
): Promise<void> {
  const iframe = shownPreviewFrame(given);
  const sameLoad = samePreviewLoad(iframe);
  const found = await Promise.all(
    elements.map((element) => findSealedTimelineElement(iframe, element, activeCompositionPath)),
  );
  if (!retried && (!sameLoad() || shownPreviewFrame(given) !== iframe))
    return removeSealedElements(given, elements, activeCompositionPath, true);
  const handles = found.flatMap((element) => (element ? [element.handle] : []));
  if (!handles.length) return;
  await previewRequest(iframe, "remove-elements", { handles });
  await syncAfterRemoval(
    iframe,
    elements.filter((_, index) => found[index]),
    activeCompositionPath,
  );
}

function patchIframeRootDuration(iframe: HTMLIFrameElement | null, contentEnd: number): void {
  if (iframe && previewFrameOpaque(iframe)) {
    inOrder(iframe, () =>
      readPreviewDocumentCopy(iframe, (doc) => patchSealedRootDuration(iframe, doc, contentEnd)),
    );
    return;
  }
  try {
    patchDocumentRootDuration(iframe?.contentDocument ?? null, contentEnd);
  } catch {
    // Cross-origin or mid-navigation — file save is enqueued; iframe patch is best-effort.
  }
}

/** `patchDocumentRootDuration` on the frame, its root found in `copy` and matched by document order. */
async function patchSealedRootDuration(
  iframe: HTMLIFrameElement,
  copy: Document | null,
  contentEnd: number,
): Promise<void> {
  if (!copy || !Number.isFinite(contentEnd) || contentEnd <= 0) return;
  const nodes = Array.from(copy.querySelectorAll("[data-composition-id]"));
  const root =
    nodes.find((node) => !node.parentElement?.closest("[data-composition-id]")) ?? nodes[0];
  const handle =
    root &&
    (await queryPreviewElements(iframe, "[data-composition-id]"))?.matches[nodes.indexOf(root)]
      ?.handle;
  if (!handle) return;
  const duration = formatTimelineAttributeNumber(contentEnd);
  await editPreviewElement(iframe, handle, { attributes: [["data-duration", duration]] }).drawn;
}

function syncContentDuration(
  iframe: HTMLIFrameElement | null,
  doc: Document | null,
): Promise<void> {
  const end = furthestClipEndFromDocument(doc);
  if (end <= 0) return Promise.resolve();
  usePlayerStore.getState().setDuration(end);
  if (iframe && previewFrameOpaque(iframe)) return patchSealedRootDuration(iframe, doc, end);
  patchIframeRootDuration(iframe, end);
  return Promise.resolve();
}

export function applyPreviewTimingDuration(
  iframe: HTMLIFrameElement | null,
  activeCompPath: string | null,
  changes: readonly { element: TimelineElement; start: number; duration?: number }[],
) {
  const end = (change: (typeof changes)[number]) =>
    change.start + (change.duration ?? change.element.duration);
  const duration = usePlayerStore.getState().duration;
  const needsExtension = changes.some((change) => end(change) > duration);
  const local = changes.filter(({ element }) => editsActiveFile(element, activeCompPath));
  if (!local.length) return { needsExtension, rollbackDuration: () => undefined };

  const rollbackDuration = captureDurationRollback(iframe);
  extendRootDurationIfNeeded(Math.max(...local.map(end)));
  syncPreviewContentDuration(iframe);
  return { needsExtension, rollbackDuration };
}

/** Keep the duration readout and live root aligned with optimistically patched clips. */
function syncPreviewContentDuration(iframe: HTMLIFrameElement | null): void {
  if (iframe && previewFrameOpaque(iframe)) {
    inOrder(iframe, () => syncPreviewDurationNow(iframe));
    return;
  }
  void syncPreviewDurationNow(iframe);
}

function syncPreviewDurationNow(iframe: HTMLIFrameElement | null): Promise<void> {
  if (iframe && previewFrameOpaque(iframe)) {
    return readPreviewDocumentCopy(iframe, (doc) => syncContentDuration(iframe, doc));
  }
  return syncContentDuration(iframe, iframe?.contentDocument ?? null);
}

/** Restore both store and live-root duration when a timing persist fails. */
export function captureDurationRollback(iframe: HTMLIFrameElement | null): () => void {
  const previousDuration = usePlayerStore.getState().duration;
  const rollback = () => {
    if (usePlayerStore.getState().duration === previousDuration) return;
    usePlayerStore.getState().setDuration(previousDuration);
    patchIframeRootDuration(iframe, previousDuration);
  };
  return () => {
    if (iframe && previewFrameOpaque(iframe)) inOrder(iframe, async () => rollback());
    else rollback();
  };
}
