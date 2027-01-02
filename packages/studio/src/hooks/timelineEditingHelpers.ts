import type { TimelineAttributeValue } from "../player/components/timelineCallbacks";
import {
  HF_AUDIO_AUTOMATION_ATTR,
  HF_AUDIO_AUTOMATION_DATA_KEY,
} from "@hyperframes/core/audio-automation";
import { HF_AUDIO_FX_ATTR } from "@hyperframes/core/audio-fx";
import { sourceTimeAt } from "@hyperframes/core/speed-ramp";
import { type TimelineElement, usePlayerStore } from "../player/store/playerStore";
import { toAuthoredStart } from "../player/store/timelineElement";
import {
  applyPatchByTarget,
  findTagByTarget,
  readAttributeByTarget,
  readTagSnippetByTarget,
  servedSource,
  type PatchOperation,
} from "../utils/sourcePatcher";
import {
  formatTimelineAttributeNumber,
  formatTimelineMediaOffset,
} from "../player/components/timelineEditing";
import {
  furthestClipEndFromDocument,
  playbackStartAttributeForElement,
  readPlaybackStartAttributes,
} from "../player/lib/timelineElementHelpers";
import { clipRateSpec, trimmedAutomation } from "../player/components/timelineGroupEditing";
import { UNADDRESSABLE_CLIP } from "../player/components/timelineEditCapabilities";
import {
  editContextTarget,
  saveProjectFilesWithHistory,
  writeProjectFilesWithHistoryInQueue,
  type EditContextTarget,
  type RecordEditInput,
} from "../utils/studioFileHistory";
import { serializeStudioFileMutations } from "../utils/studioFileMutationCoordinator";
import { setCompositionDurationToContent } from "../utils/timelineAssetDrop";
import { rootCompositionDurationOf } from "../utils/rootDuration";
import { readFileContent } from "./timelineTimingSync";
import { openingStudioEdit } from "../utils/studioPendingEdits";
import {
  findElementForSelection,
  findElementForTimelineElement,
} from "../components/editor/domEditingElement";
import type { StudioEditIds } from "../utils/studioPendingEdits";
export { deleteSelectedKeyframes } from "./deleteSelectedKeyframes";
export { readFileContent };
export function extendRootDurationIfNeeded(newEnd: number): boolean {
  const store = usePlayerStore.getState();
  if (newEnd <= store.duration) return false;
  store.setDuration(newEnd);
  return true;
}
// ── Types ──
export type { RecordEditInput } from "../utils/studioFileHistory";
export function buildPatchTarget(element: {
  domId?: string;
  hfId?: string;
  selector?: string;
  selectorIndex?: number;
}) {
  if (element.domId) {
    return {
      id: element.domId,
      hfId: element.hfId,
      selector: element.selector,
      selectorIndex: element.selectorIndex,
    };
  }
  if (element.hfId) {
    return { hfId: element.hfId, selector: element.selector, selectorIndex: element.selectorIndex };
  }
  if (element.selector) {
    return { selector: element.selector, selectorIndex: element.selectorIndex };
  }
  return null;
}
export type PatchTarget = NonNullable<ReturnType<typeof buildPatchTarget>>;

class TimelineClipUnaddressableError extends Error {
  override name = "TimelineClipUnaddressableError";
  constructor() {
    super(UNADDRESSABLE_CLIP);
  }
}

export function requirePatchTarget(element: Parameters<typeof buildPatchTarget>[0]): PatchTarget {
  const target = buildPatchTarget(element);
  if (!target) throw new TimelineClipUnaddressableError();
  return target;
}

/** A clip's entry in the history: how to find the element again, and the name the clip wears on the timeline. */
function timelineEditTarget(path: string, element: TimelineElement): EditContextTarget | null {
  const patchTarget = buildPatchTarget(element);
  return patchTarget && editContextTarget(path, { ...patchTarget, label: element.label });
}
// The runtime re-reads data-start/data-duration from the DOM on each sync tick
// (packages/core/src/runtime/init.ts:1324-1368), so attribute mutations here are
// picked up automatically on the next frame without a rebind call.
export function findTimelineElementInIframe(
  iframe: HTMLIFrameElement | null,
  element: TimelineElement,
  activeCompositionPath: string | null = null,
): Element | null {
  try {
    const doc = iframe?.contentDocument;
    return doc ? findTimelineElementInDocument(doc, element, activeCompositionPath) : null;
  } catch {
    return null;
  }
}

export function findTimelineElementInDocument(
  doc: Document,
  element: TimelineElement,
  activeCompositionPath: string | null,
): Element | null {
  try {
    if (element.kind === "composition" && element.compositionSrc) {
      return findElementForTimelineElement(doc, element, {
        activeCompositionPath,
        isMasterView: true,
      });
    }
    return findElementForSelection(
      doc,
      {
        hfId: element.hfId,
        id: element.domId,
        selector: element.selector,
        selectorIndex: element.selectorIndex,
        sourceFile: element.sourceFile || activeCompositionPath || "index.html",
      },
      activeCompositionPath,
    );
  } catch {
    return null;
  }
}
// fallow-ignore-next-line complexity
function resolveResizePlaybackStart(
  original: string,
  target: PatchTarget,
  element: TimelineElement,
  updates: Pick<TimelineElement, "start" | "playbackStart">,
): { attrName: string; value: number } | null {
  if (updates.playbackStart != null) {
    const attrName = playbackStartAttributeForElement(element).slice("data-".length);
    return { attrName, value: updates.playbackStart };
  }
  const trimDelta = updates.start - element.start;
  if (trimDelta === 0) return null;
  const source = readPlaybackStartAttributes((name) =>
    readAttributeByTarget(original, target, name),
  );
  if (source.playbackStart == null) return null;
  const attrName = playbackStartAttributeForElement({ kind: element.kind, ...source }).slice(
    "data-".length,
  );
  return {
    attrName,
    value: Math.max(
      0,
      source.playbackStart +
        sourceTimeAt(
          clipRateSpec({
            playbackRate: element.playbackRate,
            automation: readAttributeByTarget(original, target, HF_AUDIO_AUTOMATION_ATTR),
          }),
          trimDelta,
        ),
    ),
  };
}

export function applyTimelineMoveAttributes(
  original: string,
  target: PatchTarget,
  start: number,
  duration: number,
  track?: number,
  audioGroup?: null,
): string {
  if (!Number.isFinite(start) || !Number.isFinite(duration)) {
    console.warn(
      `[Timeline] applyTimelineMoveAttributes: non-finite timing (start=${start}, duration=${duration}). Patch skipped`,
    );
    return original;
  }
  let patched = applyPatchByTarget(original, target, {
    type: "attribute",
    property: "start",
    value: formatTimelineAttributeNumber(start),
    resolvedDuration: duration,
  });
  if (track != null && Number.isFinite(track)) {
    patched = applyPatchByTarget(patched, target, {
      type: "attribute",
      property: "track-index",
      value: formatTimelineAttributeNumber(track),
    });
  }
  if (audioGroup === null)
    patched = applyPatchByTarget(patched, target, {
      type: "attribute",
      property: "data-audio-group",
      value: null,
    });
  return patched;
}

// Root data-duration follows the furthest clip end in the source; the store's durations are
// truncated to the current length, so reading them would ratchet the duration down every edit.
export function syncCompositionDurationToContent(source: string): string {
  return syncCompositionDurationWithEnd(source).source;
}

/** The synced source and the clip end it was synced to, from one parse of the source. */
export function syncCompositionDurationWithEnd(source: string): {
  source: string;
  contentEnd: number;
} {
  const doc = new DOMParser().parseFromString(source, "text/html");
  const contentEnd = furthestClipEndFromDocument(doc);
  const synced = setCompositionDurationToContent(
    source,
    contentEnd,
    rootCompositionDurationOf(doc),
  );
  return { source: synced, contentEnd };
}

export function buildTimelineMoveTimingPatch(
  original: string,
  target: PatchTarget,
  start: number,
  duration: number,
  track?: number,
  audioGroup?: null,
): string {
  const patched = applyTimelineMoveAttributes(original, target, start, duration, track, audioGroup);
  // A non-finite timing skips the patch above; skip the duration sync with it.
  return !(Number.isFinite(start) && Number.isFinite(duration))
    ? patched
    : syncCompositionDurationToContent(patched);
}

export function applyTimelineResizeAttributes(
  original: string,
  target: PatchTarget,
  element: TimelineElement,
  updates: Pick<TimelineElement, "start" | "duration" | "playbackStart">,
): string {
  const pbs = resolveResizePlaybackStart(original, target, element, updates);
  let patched = applyPatchByTarget(original, target, {
    type: "attribute",
    property: "start",
    value: formatTimelineAttributeNumber(toAuthoredStart(element, updates.start)),
  });
  patched = applyPatchByTarget(patched, target, {
    type: "attribute",
    property: "duration",
    value: formatTimelineAttributeNumber(updates.duration),
  });
  if (pbs) {
    patched = applyPatchByTarget(patched, target, {
      type: "attribute",
      property: pbs.attrName,
      value: formatTimelineMediaOffset(pbs.value),
    });
  }
  const automation = trimmedAutomation(
    {
      start: element.start,
      automation: readAttributeByTarget(original, target, HF_AUDIO_AUTOMATION_ATTR),
      fxChain: readAttributeByTarget(original, target, HF_AUDIO_FX_ATTR),
    },
    updates.start,
  );
  return automation && updates.start !== element.start
    ? applyPatchByTarget(patched, target, {
        type: "attribute",
        property: HF_AUDIO_AUTOMATION_DATA_KEY,
        value: automation,
      })
    : patched;
}

export function buildTimelineResizeTimingPatch(
  ...args: Parameters<typeof applyTimelineResizeAttributes>
): string {
  return syncCompositionDurationToContent(applyTimelineResizeAttributes(...args));
}

export interface PersistTimelineEditInput {
  projectId: string;
  element: TimelineElement;
  activeCompPath: string | null;
  label: string;
  buildPatches: (original: string, target: PatchTarget) => string;
  writeProjectFile: (path: string, content: string, expectedContent?: string) => Promise<void>;
  recordEdit: (input: RecordEditInput) => Promise<void>;
  pendingTimelineEditPathRef: React.MutableRefObject<Set<string>>;
  coalesceKey?: string;
  coalesceMs?: number;
  editIds: StudioEditIds;
}

export async function persistTimelineEdit(input: PersistTimelineEditInput): Promise<void> {
  const targetPath = input.element.sourceFile || input.activeCompPath || "index.html";
  const patchTarget = requirePatchTarget(input.element);

  await saveProjectFilesWithHistory({
    projectId: input.projectId,
    label: input.label,
    targets: [editContextTarget(targetPath, { ...patchTarget, label: input.element.label })],
    coalesceKey: input.coalesceKey,
    coalesceMs: input.coalesceMs,
    files: {
      [targetPath]: (current) => {
        const patched = patchTimelineChangesInSource(current, targetPath, [
          { element: input.element, buildPatches: input.buildPatches },
        ]);
        if (patched !== current) input.pendingTimelineEditPathRef.current.add(targetPath);
        return patched;
      },
    },
    readFile: (path) => readFileContent(input.projectId, path),
    writeFile: input.writeProjectFile,
    recordEdit: input.recordEdit,
    editIds: input.editIds,
  });
}

export interface PersistTimelineBatchChange {
  element: TimelineElement;
  buildPatches: (original: string, target: PatchTarget) => string;
}

/** One batch change per element, each applying the same patch operation. */
export function operationChanges(
  elements: readonly TimelineElement[],
  operation: PatchOperation,
): PersistTimelineBatchChange[] {
  return elements.map((element) => ({
    element,
    buildPatches: (html, target) => applyPatchByTarget(html, target, operation),
  }));
}

const RENAMED_MOUNT = /__hf\d+"?\]?$/;
const lookup = (value: string, kind: string) =>
  RENAMED_MOUNT.test(value) ? `runtime-renamed ${kind}` : kind;
const selectorLookup = (selector: string) =>
  selector.startsWith("[data-composition-id=")
    ? lookup(selector, "composition id")
    : /^\.[\w-]+$/.test(selector) && "class";

function missedLookups(element: Pick<TimelineElement, "sourceFile">, target: PatchTarget): string {
  const kinds = [target.hfId && "hf-id", target.id && lookup(target.id, "id")];
  const by = [...kinds, target.selector && selectorLookup(target.selector)].filter(Boolean);
  return `by ${by.join(", ") || "nothing"}; ${element.sourceFile ? "file from the clip" : "no file on the clip"}`;
}

/** Patches each change into `source`, failing loudly on a target the file does not hold. */
export function patchTimelineChangesInSource(
  source: string,
  targetPath: string,
  changes: readonly PersistTimelineBatchChange[],
): string {
  let current = source;
  for (const { element, buildPatches } of changes) {
    const target = requirePatchTarget(element);
    current = servedSource(current, target);
    // Resolve first: a member already at its target values patches to the same string, a missing one must throw.
    if (!findTagByTarget(current, target)) {
      throw new Error(
        `Unable to patch timeline element ${element.id} in ${targetPath} (${missedLookups(element, target)})`,
      );
    }
    current = buildPatches(current, target);
  }
  return current;
}

export interface PersistTimelineBatchEditInput {
  projectId: string;
  activeCompPath: string | null;
  label: string;
  changes: PersistTimelineBatchChange[];
  writeProjectFile: (path: string, content: string, expectedContent?: string) => Promise<void>;
  recordEdit: (input: RecordEditInput) => Promise<void>;
  pendingTimelineEditPathRef: React.MutableRefObject<Set<string>>;
  coalesceKey?: string;
  /** Per-entry undo coalesce window override (ms) — see EditHistoryEntry.coalesceMs. */
  coalesceMs?: number;
  editIds: StudioEditIds;
}

export async function persistTimelineBatchEdit(
  input: PersistTimelineBatchEditInput,
): Promise<void> {
  const changesByPath = new Map<string, PersistTimelineBatchChange[]>();
  for (const change of input.changes) {
    const targetPath = change.element.sourceFile || input.activeCompPath || "index.html";
    changesByPath.set(targetPath, [...(changesByPath.get(targetPath) ?? []), change]);
  }
  const buildFile = (targetPath: string) => (original: string) => {
    const patched = patchTimelineChangesInSource(
      original,
      targetPath,
      changesByPath.get(targetPath)!,
    );
    const next = syncCompositionDurationToContent(patched);
    if (next !== original) input.pendingTimelineEditPathRef.current.add(targetPath);
    return next;
  };

  await saveProjectFilesWithHistory({
    projectId: input.projectId,
    label: input.label,
    targets: input.changes.flatMap((change) => {
      const path = change.element.sourceFile || input.activeCompPath || "index.html";
      return timelineEditTarget(path, change.element) ?? [];
    }),
    coalesceKey: input.coalesceKey,
    coalesceMs: input.coalesceMs,
    files: Object.fromEntries([...changesByPath.keys()].map((path) => [path, buildFile(path)])),
    readFile: (path) => readFileContent(input.projectId, path),
    writeFile: input.writeProjectFile,
    recordEdit: input.recordEdit,
    editIds: input.editIds,
  });
}

/** What the file holds for `attr` once queued writes to it land; undefined when unreadable. */
export async function readSavedAttribute(
  projectId: string | null,
  targetPath: string,
  patchTarget: PatchTarget | null,
  attr: string,
  writeFile: (path: string, content: string, expectedContent?: string) => Promise<void>,
): Promise<string | null | undefined> {
  if (!projectId || !patchTarget) return undefined;
  const html = await serializeStudioFileMutations(writeFile, [targetPath], () =>
    readFileContent(projectId, targetPath),
  ).catch(() => null);
  return html === null ? undefined : readTargetAttribute(html, patchTarget, attr);
}

/** What `html` holds for `attr` on the target; undefined when the target is not in it. */
export function readTargetAttribute(
  html: string,
  patchTarget: PatchTarget,
  attr: string,
): string | null | undefined {
  if (readTagSnippetByTarget(html, patchTarget) === undefined) return undefined;
  return readAttributeByTarget(html, patchTarget, attr) ?? null;
}

export { formatTimelineAttributeNumber };

export { patchDocumentRootDuration } from "./timelineEditingGsap";

export function editedAttributes(attr: string, value: TimelineAttributeValue) {
  return value && typeof value === "object" ? [attr, ...value.also] : [attr];
}

interface PersistElementAttributeInput {
  projectId: string;
  targetPath: string;
  patchTarget: PatchTarget;
  attr: string;
  value: TimelineAttributeValue;
  label: string;
  writeProjectFile: (path: string, content: string) => Promise<void>;
  recordEdit: (input: RecordEditInput) => Promise<void>;
  pendingTimelineEditPathRef: { current: Set<string> };
  /** Write the attribute directly on the live preview DOM node. */
  patchLive: (value: string | null, name: string) => void;
  /** What the file held for the attribute, read inside the queue before this write. */
  onFileRead: (value: string | null, name: string) => void;
}

function prepareAttributeEdit(
  before: string,
  patchTarget: PatchTarget,
  attr: string,
  edit: TimelineAttributeValue,
  read: (name: string) => string | null,
  onFileRead: PersistElementAttributeInput["onFileRead"],
) {
  const names = editedAttributes(attr, edit);
  for (const name of names) onFileRead(read(name), name);
  const updates = edit !== null && typeof edit === "object" ? edit.resolve(read) : { [attr]: edit };
  let patched = before;
  for (const [property, value] of Object.entries(updates)) {
    if (!names.includes(property)) throw new Error("Unexpected clip attribute");
    patched = applyPatchByTarget(patched, patchTarget, { type: "attribute", property, value });
  }
  return { updates, patched };
}

// Clip attributes saved to source and patched onto the live preview, reverted on a failed save.
async function persistElementAttributeInEdit(
  editIds: StudioEditIds,
  {
    projectId,
    targetPath,
    patchTarget,
    attr,
    value: edit,
    label,
    writeProjectFile,
    recordEdit,
    pendingTimelineEditPathRef,
    patchLive,
    onFileRead,
  }: PersistElementAttributeInput,
): Promise<string[]> {
  // Joins the file's mutation queue before reading, so saves land in the order they start
  // and each patches what the save before it wrote. Resolve the target before patching
  // the live DOM, so an unresolvable target never leaves an unsaved preview.
  return serializeStudioFileMutations(writeProjectFile, [targetPath], async () => {
    const before = await readFileContent(projectId, targetPath);
    if (readTagSnippetByTarget(before, patchTarget) === undefined) {
      throw new Error(`Unable to patch element in ${targetPath}`);
    }
    const read = (name: string) => readAttributeByTarget(before, patchTarget, name) ?? null;
    const { updates, patched } = prepareAttributeEdit(
      before,
      patchTarget,
      attr,
      edit,
      read,
      onFileRead,
    );
    if (!Object.keys(updates).length) return [];
    for (const [name, value] of Object.entries(updates)) patchLive(value, name);

    pendingTimelineEditPathRef.current.add(targetPath);
    try {
      return await writeProjectFilesWithHistoryInQueue({
        projectId,
        label,
        files: { [targetPath]: () => patched },
        readFile: async () => before,
        writeFile: writeProjectFile,
        recordEdit,
        editIds,
      });
    } catch (error) {
      // The optimistic live write already ran; unwind it on a save failure so
      // the preview doesn't show a value that never reached disk.
      for (const name of Object.keys(updates)) patchLive(read(name), name);
      throw error;
    }
  });
}

export const persistElementAttribute = openingStudioEdit(persistElementAttributeInEdit);
