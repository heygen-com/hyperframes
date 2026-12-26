// fallow-ignore-file code-duplication
// Move/resize operation families remain parallel until SDK graduation.
import { queuedTiming } from "./pendingDeleteRipple";
import { useCallback, type MutableRefObject, type RefObject, useMemo } from "react";
import type { Composition } from "@hyperframes/sdk";
import type { TimelineElement } from "../player";
import { toAuthoredStart, toCompositionTime } from "../player/store/timelineElement";
import {
  cutoverCommittedOrThrow,
  sdkTimingBatchPersist,
  type PublishSdkSession,
} from "../utils/sdkCutover";
import {
  applyTimelineMoveAttributes,
  applyTimelineResizeAttributes,
  extendRootDurationIfNeeded,
  formatTimelineAttributeNumber,
  persistTimelineBatchEdit,
  type PersistTimelineBatchChange,
  type RecordEditInput,
} from "./timelineEditingHelpers";
import {
  captureDurationRollback,
  patchIframeDomTiming,
  patchIframeTrim,
  syncPreviewContentDuration,
} from "./previewTimingPatch";
import {
  finishGroupTimingGsapFallback,
  timingGestureStep,
  sdkTimingGsapSync,
  readFileContent,
  scaleGsapMutation,
  shiftGsapMutation,
} from "./timelineTimingSync";
import type { GsapMutationStatus } from "./gsapMutationClient";
import {
  getStudioSaveErrorMessage,
  getStudioSaveErrorTone,
  toastFailure,
  type StudioToastFailure,
} from "../utils/studioSaveDiagnostics";
import {
  enqueueTimelineEdit,
  refuseWithEarlier,
  isClosed,
  shownPreview,
  whileShown,
  type TimelineEditQueue,
} from "./timelineEditQueue";
import { openingStudioEdit } from "../utils/studioPendingEdits";
import type { StudioEditIds } from "../utils/studioPendingEdits";

export interface TimelineGroupMoveChange {
  element: TimelineElement;
  start: number;
  track?: number;
  audioGroup?: null;
}

export interface TimelineGroupResizeChange {
  element: TimelineElement;
  start: number;
  duration: number;
  playbackStart?: number;
}

export interface TimelineGroupCommitOptions {
  beforeTiming?: Promise<void>;
  afterDelete?: Promise<boolean>;
  /** Runs before writing when an edit queued earlier was refused; throwing refuses this one. */
  ifEarlierRefused?: (error: unknown) => void;
  coalesceKey?: string;
  // A follow-up folded into another gesture's coalesceKey carries that gesture's label.
  label?: string;
  // For a caller that toasts its own, more specific failure.
  suppressFailureToast?: boolean;
}

// A follow-up shift closes a gap relative to the earlier edit. A drag sets a destination.
function moveKind(options?: TimelineGroupCommitOptions) {
  return options?.beforeTiming || options?.afterDelete ? "relative" : "move";
}

interface UseTimelineGroupEditingOptions {
  activeCompPath: string | null;
  editQueueRef: TimelineEditQueue;
  forceReloadSdkSession?: () => void;
  invalidateGsapCache?: () => void;
  isRecordingRef?: RefObject<boolean>;
  pendingTimelineEditPathRef: MutableRefObject<Set<string>>;
  previewIframeRef: RefObject<HTMLIFrameElement | null>;
  recordEdit: (input: RecordEditInput) => Promise<void>;
  reloadPreview: () => void;
  sdkSession?: Composition | null;
  publishSdkSession?: PublishSdkSession;
  showToast: (message: string, tone?: "error" | "info", failure?: StudioToastFailure) => void;
  writeProjectFile: (path: string, content: string, expectedContent?: string) => Promise<void>;
}

function targetPathFor(element: TimelineElement, activeCompPath: string | null): string {
  return element.sourceFile || activeCompPath || "index.html";
}

function allChangesSharePath(
  changes: readonly { element: TimelineElement }[],
  activeCompPath: string | null,
): string | null {
  const firstPath = changes[0] ? targetPathFor(changes[0].element, activeCompPath) : null;
  if (!firstPath) return null;
  return changes.every((change) => targetPathFor(change.element, activeCompPath) === firstPath)
    ? firstPath
    : null;
}

function toSdkTimingChanges<T extends { element: TimelineElement }>(
  changes: readonly T[],
  timingUpdate: (change: T) => { start: number; duration?: number },
): Array<{ hfId: string; timingUpdate: { start: number; duration?: number } } | null> {
  return changes.map((change) =>
    change.element.hfId ? { hfId: change.element.hfId, timingUpdate: timingUpdate(change) } : null,
  );
}

function resizeTrimsMedia(change: TimelineGroupResizeChange): boolean {
  return (
    change.playbackStart != null ||
    (change.start !== change.element.start &&
      (change.element.playbackStart != null || change.element.automation != null))
  );
}

export function useTimelineGroupEditing({
  activeCompPath,
  editQueueRef,
  forceReloadSdkSession,
  invalidateGsapCache,
  isRecordingRef,
  pendingTimelineEditPathRef,
  previewIframeRef,
  recordEdit,
  reloadPreview,
  sdkSession,
  publishSdkSession,
  showToast,
  writeProjectFile,
}: UseTimelineGroupEditingOptions) {
  const enqueueGroupOperation = useCallback(
    (
      label: string,
      ifEarlierRefused: ((error: unknown) => void) | undefined,
      operation: (projectId: string) => Promise<void>,
    ): Promise<void> => {
      if (isRecordingRef?.current) {
        showToast("Cannot edit timeline while recording", "error");
        return Promise.reject(new Error(`${label}: blocked while recording`));
      }
      if (!editQueueRef.projectId) return Promise.reject(new Error(`${label}: no active project`));
      // The raw (rejecting) promise lets the gesture owner roll back on a real failure.
      return enqueueTimelineEdit(editQueueRef, operation, {
        label,
        ifEarlierRefused,
      });
    },
    [editQueueRef, isRecordingRef, showToast],
  );

  const persistServerBatch = useCallback(
    async (
      projectId: string,
      label: string,
      batchChanges: PersistTimelineBatchChange[],
      step: { coalesceKey: string; coalesceMs?: number; editIds: StudioEditIds },
    ) => {
      await persistTimelineBatchEdit({
        projectId,
        activeCompPath,
        label,
        changes: batchChanges,
        writeProjectFile,
        recordEdit,
        pendingTimelineEditPathRef: isClosed(editQueueRef)
          ? { current: new Set<string>() }
          : pendingTimelineEditPathRef,
        ...step,
      });
      whileShown(editQueueRef, () => forceReloadSdkSession?.());
    },
    [
      activeCompPath,
      editQueueRef,
      forceReloadSdkSession,
      pendingTimelineEditPathRef,
      recordEdit,
      writeProjectFile,
    ],
  );

  // Shared SDK fast path for group move/resize: eligible when nothing needs the
  // server (no root-duration growth, one shared file, every change SDK-addressable
  // and `eligible` per the caller's own gate). Returns the SDK's GSAP sync (null: the
  // server syncs) when it handled the edit; null → caller falls through to the server.
  const trySdkBatchPersist = useCallback(
    async (input: {
      projectId: string;
      changes: readonly { element: TimelineElement }[];
      sdkChanges: Array<{
        hfId: string;
        timingUpdate: { start: number; duration?: number };
      } | null>;
      eligible: boolean;
      needsExtension: boolean;
      label: string;
      coalesceKey: string;
      coalesceMs?: number;
      editIds: StudioEditIds;
    }): Promise<{ sdkGsap: GsapMutationStatus | null } | null> => {
      const sharedPath = allChangesSharePath(input.changes, activeCompPath);
      const canUseSdk =
        !input.needsExtension &&
        sharedPath !== null &&
        input.eligible &&
        input.sdkChanges.every((change) => change !== null);
      if (!canUseSdk) return null;
      const shown = shownPreview(editQueueRef, {
        iframeRef: previewIframeRef,
        reloadPreview,
        publishSdkSession,
      });
      const result = await sdkTimingBatchPersist(
        input.sdkChanges.filter((change): change is NonNullable<typeof change> => change !== null),
        sharedPath,
        sdkSession,
        {
          editHistory: { recordEdit },
          writeProjectFile,
          reloadPreview: shown.reload,
          compositionPath: activeCompPath,
          readProjectFile: (path) => readFileContent(input.projectId, path),
          publishSession: shown.publish,
        },
        {
          label: input.label,
          coalesceKey: input.coalesceKey,
          coalesceMs: input.coalesceMs,
          skipRefresh: true,
          editIds: input.editIds,
        },
      );
      return cutoverCommittedOrThrow(result) ? { sdkGsap: sdkTimingGsapSync(result) } : null;
    },
    [
      activeCompPath,
      editQueueRef,
      previewIframeRef,
      publishSdkSession,
      recordEdit,
      reloadPreview,
      sdkSession,
      writeProjectFile,
    ],
  );

  const handleTimelineGroupMoveInEdit = useCallback(
    (
      editIds: StudioEditIds,
      changes: TimelineGroupMoveChange[],
      options?: TimelineGroupCommitOptions,
    ) => {
      if (changes.length === 0) return Promise.resolve();
      for (const change of changes) {
        const attrs: Array<[string, string]> = [
          [
            "data-start",
            formatTimelineAttributeNumber(toAuthoredStart(change.element, change.start)),
          ],
        ];
        if (change.track != null) {
          attrs.push(["data-track-index", formatTimelineAttributeNumber(change.track)]);
        }
        patchIframeDomTiming(previewIframeRef.current, change.element, attrs, activeCompPath);
      }

      // Track-only: the renderer never reads data-track-index, so there is nothing to GSAP-shift or sync.
      const trackOnly = changes.every((change) => change.start === change.element.start);

      const maxEnd = Math.max(...changes.map((change) => change.start + change.element.duration));
      // Snapshot the duration BEFORE the optimistic updates below so a failed
      // persist can roll the readout + live root back (see captureDurationRollback).
      const rollbackDuration = captureDurationRollback(previewIframeRef.current);
      const shown = shownPreview(editQueueRef, { iframeRef: previewIframeRef, reloadPreview });
      // needsExtension gates the SDK path (setTiming can't grow the root duration),
      // so read the store BEFORE the readout sync below optimistically updates it.
      // Track-only batches leave every clip end unchanged, so both this and the
      // readout sync below are provable no-ops there — kept unconditional so the
      // duration machinery stays on one code path.
      const needsExtension = extendRootDurationIfNeeded(maxEnd);
      // Optimistic duration readout: content-driven (grow AND shrink), read from
      // the just-patched live DOM. See syncPreviewContentDuration.
      syncPreviewContentDuration(previewIframeRef.current);
      const step = {
        ...timingGestureStep("timeline-group-move", options),
        editIds,
      };
      const { coalesceKey } = step;
      const label = options?.label ?? "Move timeline clips";
      const timing = queuedTiming(editQueueRef, changes, moveKind(options));
      return enqueueGroupOperation(label, options?.ifEarlierRefused, async (projectId) => {
        if (options?.afterDelete && !(await options.afterDelete)) return;
        await options?.beforeTiming;
        changes = timing();
        const sdk = await trySdkBatchPersist({
          projectId,
          changes,
          sdkChanges: toSdkTimingChanges(changes, (change) => ({
            start: toAuthoredStart(change.element, change.start),
          })),
          eligible: changes.every(
            (change) => change.track == null && change.audioGroup === undefined,
          ),
          needsExtension,
          label,
          ...step,
        });
        if (!sdk) {
          await persistServerBatch(
            projectId,
            label,
            changes.map((change) => ({
              element: change.element,
              buildPatches: (original, target) =>
                applyTimelineMoveAttributes(
                  original,
                  target,
                  toAuthoredStart(change.element, change.start),
                  change.element.duration,
                  change.track,
                  change.audioGroup,
                ),
            })),
            step,
          );
        }
        // Track-only: no timing delta → no GSAP positions to shift and no
        // reload (see the trackOnly doc above). Mixed batches (any start
        // change) keep the full fallback below.
        if (trackOnly) return;
        // The timing persist above already committed to disk, so the cached
        // GSAP read is stale whether or not the position rewrite succeeded —
        // invalidate on the error path too (matches the single-element path's
        // `.finally`), or a failed rewrite leaves the editor reading old tweens.
        try {
          await finishGroupTimingGsapFallback({
            projectId,
            iframe: shown.iframe(),
            reloadPreview: shown.reload,
            label,
            errorLabel: "Failed to shift GSAP positions",
            coalesceKey,
            recordEdit,
            writeProjectFile,
            activeCompPath,
            changes,
            sdkGsap: sdk?.sdkGsap,
            editIds,
            resolveChangePath: (element) => targetPathFor(element, activeCompPath),
            mutationFor: (change) =>
              shiftGsapMutation(change.element, change.start - change.element.start),
          });
        } finally {
          whileShown(editQueueRef, () => invalidateGsapCache?.());
        }
      }).catch((error) => {
        // Failed persist: revert the optimistic duration readout + live root
        // alongside the gesture owner's store rollback.
        whileShown(editQueueRef, rollbackDuration);
        if (options?.suppressFailureToast) {
          console.error("[Timeline] group move failed to persist", error);
        } else {
          showToast(
            getStudioSaveErrorMessage(error),
            getStudioSaveErrorTone(error),
            toastFailure("move", error),
          );
        }
        throw error;
      });
    },
    [
      activeCompPath,
      editQueueRef,
      enqueueGroupOperation,
      persistServerBatch,
      previewIframeRef,
      recordEdit,
      reloadPreview,
      trySdkBatchPersist,
      showToast,
      invalidateGsapCache,
      writeProjectFile,
    ],
  );
  const handleTimelineGroupMove = useMemo(
    () => openingStudioEdit(handleTimelineGroupMoveInEdit),
    [handleTimelineGroupMoveInEdit],
  );

  const handleTimelineGroupResizeInEdit = useCallback(
    (
      editIds: StudioEditIds,
      changes: TimelineGroupResizeChange[],
      options?: TimelineGroupCommitOptions,
    ) => {
      if (changes.length === 0) return Promise.resolve();
      const rollbackTrims = changes.map((change) =>
        patchIframeTrim(previewIframeRef.current, change.element, change, activeCompPath),
      );

      const maxEnd = Math.max(...changes.map((change) => change.start + change.duration));
      // Snapshot the duration BEFORE the optimistic updates below so a failed
      // persist can roll the readout + live root back (see captureDurationRollback).
      const rollbackDuration = captureDurationRollback(previewIframeRef.current);
      const shown = shownPreview(editQueueRef, { iframeRef: previewIframeRef, reloadPreview });
      // needsExtension gates the SDK path (setTiming can't grow the root duration),
      // so read the store BEFORE the readout sync below optimistically updates it.
      const needsExtension = extendRootDurationIfNeeded(maxEnd);
      // Optimistic duration readout: content-driven (grow AND shrink), read from
      // the just-patched live DOM. See syncPreviewContentDuration.
      syncPreviewContentDuration(previewIframeRef.current);
      const step = {
        ...timingGestureStep("timeline-group-resize", options),
        editIds,
      };
      const { coalesceKey } = step;
      const derivedStarts = refuseWithEarlier;
      const timing = queuedTiming(editQueueRef, changes);
      return enqueueGroupOperation("Resize timeline clips", derivedStarts, async (projectId) => {
        await options?.beforeTiming;
        changes = timing();
        const sdk = await trySdkBatchPersist({
          projectId,
          changes,
          sdkChanges: toSdkTimingChanges(changes, (change) => ({
            start: toAuthoredStart(change.element, change.start),
            duration: change.duration,
          })),
          eligible: changes.every((change) => !resizeTrimsMedia(change)),
          needsExtension,
          label: "Resize timeline clips",
          ...step,
        });
        if (!sdk) {
          await persistServerBatch(
            projectId,
            "Resize timeline clips",
            changes.map((change) => ({
              element: change.element,
              buildPatches: (original, target) =>
                applyTimelineResizeAttributes(original, target, change.element, {
                  start: change.start,
                  duration: change.duration,
                  playbackStart: change.playbackStart,
                }),
            })),
            step,
          );
        }
        // See the move path: the timing persist is already on disk, so the GSAP
        // cache must be invalidated even when the position rewrite throws.
        try {
          await finishGroupTimingGsapFallback({
            projectId,
            iframe: shown.iframe(),
            reloadPreview: shown.reload,
            label: "Resize timeline clips",
            errorLabel: "Failed to scale GSAP positions",
            coalesceKey,
            recordEdit,
            writeProjectFile,
            activeCompPath,
            changes,
            sdkGsap: sdk?.sdkGsap,
            editIds,
            resolveChangePath: (element) => targetPathFor(element, activeCompPath),
            mutationFor: (change) =>
              scaleGsapMutation(
                change.element,
                toCompositionTime(change.element, change.element.start),
                change.element.duration,
                toCompositionTime(change.element, change.start),
                change.duration,
              ),
          });
        } finally {
          whileShown(editQueueRef, () => invalidateGsapCache?.());
        }
      }).catch((error) => {
        // Failed persist: revert the optimistic duration readout + live root
        // alongside the gesture owner's store rollback.
        whileShown(editQueueRef, () => rollbackTrims.forEach((rollback) => rollback()));
        whileShown(editQueueRef, rollbackDuration);
        showToast(
          getStudioSaveErrorMessage(error),
          getStudioSaveErrorTone(error),
          toastFailure("resize", error),
        );
        throw error;
      });
    },
    [
      activeCompPath,
      editQueueRef,
      enqueueGroupOperation,
      persistServerBatch,
      previewIframeRef,
      recordEdit,
      reloadPreview,
      trySdkBatchPersist,
      showToast,
      invalidateGsapCache,
      writeProjectFile,
    ],
  );
  const handleTimelineGroupResize = useMemo(
    () => openingStudioEdit(handleTimelineGroupResizeInEdit),
    [handleTimelineGroupResizeInEdit],
  );

  return { handleTimelineGroupMove, handleTimelineGroupResize };
}
