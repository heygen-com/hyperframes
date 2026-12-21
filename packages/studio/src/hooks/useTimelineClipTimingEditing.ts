import { useCallback } from "react";
import type { TimelineElement } from "../player";
import { toAuthoredStart, toCompositionTime } from "../player/store/timelineElement";
import {
  persistTimelineEdit,
  formatTimelineAttributeNumber,
  extendRootDurationIfNeeded,
  buildTimelineMoveTimingPatch,
  buildTimelineResizeTimingPatch,
  type PersistTimelineEditInput,
} from "./timelineEditingHelpers";
import {
  captureDurationRollback,
  patchIframeDomTiming,
  patchIframeTrim,
  syncPreviewContentDuration,
} from "./previewTimingPatch";
import {
  finishClipTimingFallback,
  sdkTimingGsapSync,
  readFileContent,
  timingGestureStep,
} from "./timelineTimingSync";
import { cutoverCommittedOrThrow, sdkTimingPersist, type CutoverResult } from "../utils/sdkCutover";
import { openStudioEdit } from "../utils/studioPendingEdits";

type SdkCommit = Extract<CutoverResult, { status: "committed" }>;
import type { TimelineMoveUpdates, UseTimelineEditingOptions } from "./useTimelineEditingTypes";
import {
  getStudioSaveErrorMessage,
  getStudioSaveErrorTone,
  toastFailure,
} from "../utils/studioSaveDiagnostics";
import {
  enqueueTimelineEdit,
  keepUnlessItOverlaps,
  refuseWithEarlier,
  isClosed,
  shownPreview,
  whileShown,
  type TimelineEditQueue,
} from "./timelineEditQueue";
import type { StudioEditIds } from "../utils/studioPendingEdits";

type UseTimelineClipTimingEditingOptions = Pick<
  UseTimelineEditingOptions,
  | "activeCompPath"
  | "showToast"
  | "writeProjectFile"
  | "recordEdit"
  | "reloadPreview"
  | "previewIframeRef"
  | "pendingTimelineEditPathRef"
  | "isRecordingRef"
  | "sdkSession"
  | "publishSdkSession"
  | "forceReloadSdkSession"
  | "invalidateGsapCache"
> & {
  editQueueRef: TimelineEditQueue;
};

/** One clip's move and resize: the timing write, then its tween rewrite, as one undo step. */
export function useTimelineClipTimingEditing({
  activeCompPath,
  showToast,
  writeProjectFile,
  recordEdit,
  reloadPreview,
  previewIframeRef,
  pendingTimelineEditPathRef,
  isRecordingRef,
  sdkSession,
  publishSdkSession,
  forceReloadSdkSession,
  invalidateGsapCache,
  editQueueRef,
}: UseTimelineClipTimingEditingOptions) {
  const enqueueEdit = useCallback(
    (
      element: TimelineElement,
      label: string,
      buildPatches: PersistTimelineEditInput["buildPatches"],
      step: ReturnType<typeof timingGestureStep> & { editIds: StudioEditIds },
      {
        ifEarlierRefused,
        trySdk,
      }: {
        ifEarlierRefused?: (error: unknown) => void;
        trySdk?: (projectId: string) => Promise<CutoverResult>;
      } = {},
    ): Promise<SdkCommit | undefined> => {
      if (isRecordingRef?.current) {
        showToast("Cannot edit timeline while recording", "error");
        return Promise.resolve(undefined);
      }
      if (!editQueueRef.projectId) return Promise.resolve(undefined);
      return enqueueTimelineEdit(
        editQueueRef,
        async (pid) => {
          const sdk = await trySdk?.(pid);
          if (sdk && cutoverCommittedOrThrow(sdk)) return sdk;
          await persistTimelineEdit({
            projectId: pid,
            element,
            activeCompPath,
            label,
            buildPatches,
            writeProjectFile,
            recordEdit,
            pendingTimelineEditPathRef: isClosed(editQueueRef)
              ? { current: new Set<string>() }
              : pendingTimelineEditPathRef,
            ...step,
          });
          whileShown(editQueueRef, () => forceReloadSdkSession?.());
          return undefined;
        },
        { label, ifEarlierRefused },
      );
    },
    [
      activeCompPath,
      recordEdit,
      writeProjectFile,
      pendingTimelineEditPathRef,
      showToast,
      isRecordingRef,
      forceReloadSdkSession,
      editQueueRef,
    ],
  );
  const handleTimelineElementMove = useCallback(
    // fallow-ignore-next-line complexity
    (element: TimelineElement, updates: TimelineMoveUpdates) =>
      openStudioEdit((editIds) => {
        // fallow-ignore-next-line complexity
        const commitMove = () => {
          const targetPath = element.sourceFile || activeCompPath || "index.html";
          const startChanged = updates.start !== element.start;
          // A vertical-only lane move (start unchanged, authored track already in updates.track) must
          // persist like any other move, or the lane snaps back on reload.
          const trackChanged = updates.track !== element.track;
          const authoredStart = toAuthoredStart(element, updates.start);
          if (startChanged || trackChanged) {
            const liveAttrs: Array<[string, string]> = [];
            if (startChanged)
              liveAttrs.push(["data-start", formatTimelineAttributeNumber(authoredStart)]);
            if (trackChanged) {
              liveAttrs.push(["data-track-index", formatTimelineAttributeNumber(updates.track)]);
            }
            patchIframeDomTiming(previewIframeRef.current, element, liveAttrs, activeCompPath);
          }

          if (!startChanged && !trackChanged) return Promise.resolve();

          // Snapshot the duration BEFORE the optimistic updates below so a failed
          // persist can roll the readout + live root back (see captureDurationRollback).
          const rollbackDuration = captureDurationRollback(previewIframeRef.current);
          // Read before the readout sync below: the SDK path (setTiming) can't grow the root duration.
          const needsExtension = extendRootDurationIfNeeded(updates.start + element.duration);
          // Optimistic duration readout from the just-patched live DOM (grows and shrinks).
          syncPreviewContentDuration(previewIframeRef.current);

          const buildMovePatches: PersistTimelineEditInput["buildPatches"] = (original, target) => {
            // Persist lane changes too — data-start-only writes let reload snap the lane back.
            const track = trackChanged ? updates.track : undefined;
            return buildTimelineMoveTimingPatch(
              original,
              target,
              authoredStart,
              element.duration,
              track,
            );
          };
          const step = { ...timingGestureStep("timeline-move"), editIds: editIds };
          const shown = shownPreview(editQueueRef, {
            iframeRef: previewIframeRef,
            reloadPreview,
            publishSdkSession,
          });
          const finishMoveGsapSync = (sdkGsap?: ReturnType<typeof sdkTimingGsapSync>) =>
            // One GSAP sync per edit: the SDK commit's own (sdkGsap), else the server rewrite here.
            finishClipTimingFallback({
              iframe: shown.iframe(),
              reloadPreview: shown.reload,
              projectId: editQueueRef.projectId,
              targetPath,
              clip: element,
              label: "Move timeline clip",
              coalesceKey: step.coalesceKey,
              recordEdit,
              writeProjectFile,
              edit: { kind: "shift", delta: updates.start - element.start },
              sdkGsap,
              editIds: step.editIds,
            }).finally(() => whileShown(editQueueRef, () => invalidateGsapCache?.()));
          const hfId = element.hfId;
          // SDK setTiming writes start only; a lane change needs the fallback's track patch.
          const sdkMove =
            sdkSession && hfId && !element.link && !needsExtension && !trackChanged
              ? (projectId: string) =>
                  sdkTimingPersist(
                    hfId,
                    targetPath,
                    { start: authoredStart },
                    sdkSession,
                    {
                      editHistory: { recordEdit },
                      writeProjectFile,
                      reloadPreview: shown.reload,
                      compositionPath: activeCompPath,
                      // Capture on-disk bytes as the undo `before` so undoing a timing move
                      // restores the file verbatim, not a normalized full-DOM re-emit.
                      readProjectFile: (path) => readFileContent(projectId, path),
                      publishSession: shown.publish,
                    },
                    { label: "Move timeline clip", ...step, skipRefresh: true },
                  )
              : undefined;
          return Promise.resolve()
            .then(() =>
              enqueueEdit(element, "Move timeline clip", buildMovePatches, step, {
                ifEarlierRefused: keepUnlessItOverlaps([{ element, start: updates.start }]),
                trySdk: sdkMove,
              }),
            )
            .then((sdk) => finishMoveGsapSync(sdk && sdkTimingGsapSync(sdk)))
            .catch((error) => {
              // Failed persist: revert the optimistic duration readout + live root.
              whileShown(editQueueRef, rollbackDuration);
              showToast(
                getStudioSaveErrorMessage(error),
                getStudioSaveErrorTone(error),
                toastFailure("move", error),
              );
              throw error;
            });
        };
        return commitMove();
      }),
    [
      previewIframeRef,
      enqueueEdit,
      activeCompPath,
      sdkSession,
      publishSdkSession,
      recordEdit,
      writeProjectFile,
      reloadPreview,
      showToast,
      invalidateGsapCache,
      editQueueRef,
    ],
  );

  const handleTimelineElementResize = useCallback(
    // fallow-ignore-next-line complexity
    (
      element: TimelineElement,
      updates: Pick<TimelineElement, "start" | "duration" | "playbackStart">,
    ) =>
      // fallow-ignore-next-line complexity
      openStudioEdit((editIds) => {
        const authoredStart = toAuthoredStart(element, updates.start);
        const rollbackTrim = patchIframeTrim(
          previewIframeRef.current,
          element,
          updates,
          activeCompPath,
        );
        // Snapshot the duration BEFORE the optimistic updates below so a failed
        // persist can roll the readout + live root back (see captureDurationRollback).
        const rollbackDuration = captureDurationRollback(previewIframeRef.current);
        // Read before the readout sync below: the SDK path (setTiming) can't grow the root duration.
        const needsExtension = extendRootDurationIfNeeded(updates.start + updates.duration);
        // Optimistic duration readout from the just-patched live DOM (grows and shrinks).
        syncPreviewContentDuration(previewIframeRef.current);
        const targetPath = element.sourceFile || activeCompPath || "index.html";
        const buildResizePatches: PersistTimelineEditInput["buildPatches"] = (original, target) => {
          return buildTimelineResizeTimingPatch(original, target, element, updates);
        };
        const trimsMedia =
          updates.playbackStart != null ||
          (updates.start !== element.start &&
            (element.playbackStart != null || element.automation != null));
        // Server-path fallback: after persisting the attr patch, scale GSAP tween
        // positions/durations on the server, then soft-reload with the rewritten
        // script (timing-only resize) — same no-flash path as move; full reload is
        // the fallback.
        const step = { ...timingGestureStep("timeline-resize"), editIds: editIds };
        const shown = shownPreview(editQueueRef, {
          iframeRef: previewIframeRef,
          reloadPreview,
          publishSdkSession,
        });
        const finishResizeGsapSync = (sdkGsap?: ReturnType<typeof sdkTimingGsapSync>) =>
          finishClipTimingFallback({
            iframe: shown.iframe(),
            reloadPreview: shown.reload,
            projectId: editQueueRef.projectId,
            targetPath,
            clip: element,
            label: "Resize timeline clip",
            coalesceKey: step.coalesceKey,
            recordEdit,
            writeProjectFile,
            edit: {
              kind: "scale",
              from: {
                start: toCompositionTime(element, element.start),
                duration: element.duration,
              },
              to: { start: toCompositionTime(element, updates.start), duration: updates.duration },
            },
            sdkGsap,
            editIds: step.editIds,
          }).finally(() => whileShown(editQueueRef, () => invalidateGsapCache?.()));
        const hfId = element.hfId;
        const sdkResize =
          sdkSession && hfId && !element.link && !trimsMedia && !needsExtension
            ? (projectId: string) =>
                sdkTimingPersist(
                  hfId,
                  targetPath,
                  { start: authoredStart, duration: updates.duration },
                  sdkSession,
                  {
                    editHistory: { recordEdit },
                    writeProjectFile,
                    reloadPreview: shown.reload,
                    compositionPath: activeCompPath,
                    // Capture on-disk bytes as the undo `before` so undoing a timing
                    // resize restores the file verbatim, not a normalized full-DOM re-emit.
                    readProjectFile: (path) => readFileContent(projectId, path),
                    publishSession: shown.publish,
                  },
                  { label: "Resize timeline clip", ...step, skipRefresh: true },
                )
            : undefined;
        const persistDone = enqueueEdit(element, "Resize timeline clip", buildResizePatches, step, {
          ifEarlierRefused: refuseWithEarlier,
          trySdk: sdkResize,
        }).then((sdk) => finishResizeGsapSync(sdk && sdkTimingGsapSync(sdk)));
        return persistDone.catch((error) => {
          // Failed persist: revert the optimistic duration readout + live root.
          whileShown(editQueueRef, rollbackTrim);
          whileShown(editQueueRef, rollbackDuration);
          showToast(
            getStudioSaveErrorMessage(error),
            getStudioSaveErrorTone(error),
            toastFailure("resize", error),
          );
          throw error;
        });
      }),
    [
      previewIframeRef,
      enqueueEdit,
      activeCompPath,
      sdkSession,
      publishSdkSession,
      recordEdit,
      writeProjectFile,
      reloadPreview,
      showToast,
      invalidateGsapCache,
      editQueueRef,
    ],
  );

  return { handleTimelineElementMove, handleTimelineElementResize };
}
