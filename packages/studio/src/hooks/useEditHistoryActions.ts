// fallow-ignore-file complexity
import { useCallback, useMemo } from "react";
import { trackHistoryStep } from "../utils/pendingHistory";
import { STUDIO_MOTION_PATH } from "../components/editor/studioMotion";
import { serializeStudioFileMutations } from "../utils/studioFileMutationCoordinator";
import type { RestoreFiles } from "../utils/gsapUndoRestore";
import { whileScriptWrites } from "../player/previewReloading";
import { frameFactsChanged } from "../player/lib/frameFacts";
import {
  beginStudioShownRestore,
  cancelNewestStudioWaitingPress,
  hasStudioPendingEdits,
  paintBackNewestStudioPendingEdit,
} from "../utils/studioPendingEdits";
import {
  useHistoryRefusalNotice,
  type HistoryRefusalNoticeOptions,
} from "./useHistoryRefusalNotice";

interface HistoryResult {
  ok: boolean;
  reason?: string;
  message?: string;
  label?: string;
  paths?: string[];
  writer?: string | null;
  undoes?: string;
  /** Per-file restored/previous content, used to soft-apply the preview. */
  files?: RestoreFiles;
  revision?: number;
}
interface HistoryFileCallbacks {
  readFile: (path: string) => Promise<string>;
  serialize?: <T>(paths: readonly string[], task: () => Promise<T>) => Promise<T>;
  claimedAfter?: number;
}
export interface EditHistoryHandle {
  undo: (cb: HistoryFileCallbacks) => Promise<HistoryResult>;
  redo: (cb: HistoryFileCallbacks) => Promise<HistoryResult>;
  predict?: (direction: "undo" | "redo") => { id: string; files: RestoreFiles } | null;
  claims?: () => number;
  state: {
    undo: ReadonlyArray<{ createdAt: number }>;
    redo: ReadonlyArray<{ createdAt: number }>;
  };
}

export interface UseEditHistoryActionsOptions extends HistoryRefusalNoticeOptions {
  editHistory: Pick<EditHistoryHandle, "undo" | "redo" | "predict" | "claims">;
  readOptionalProjectFile: (path: string) => Promise<string>;
  readProjectFile: (path: string) => Promise<string>;
  writeProjectFile: (path: string, content: string) => Promise<void>;
  syncHistoryPreviewAfterApply: (restore: Pick<HistoryResult, "paths" | "files">) => Promise<void>;
  showHistoryRestoreNow?: (files: RestoreFiles) => (() => void) | null;
  waitForPendingDomEditSaves: () => Promise<void>;
  onAfterUndoRedo?: (restore: Pick<HistoryResult, "paths" | "files">) => void;
  /** Active composition path — decides whether undo/redo must resync the SDK session. */
  activeCompPath?: string | null;
  /** Reloads the SDK session after a revert of the active comp, past the self-write suppress window. */
  forceReloadSdkSession?: () => void;
}

/** Takes one step of the project's history: the single owner of undo/redo over project files. */
export function useEditHistoryActions({
  projectId,
  editHistory,
  readOptionalProjectFile,
  readProjectFile,
  writeProjectFile,
  showToast,
  replaceToast,
  dismissToastsSaying,
  syncHistoryPreviewAfterApply,
  showHistoryRestoreNow,
  waitForPendingDomEditSaves,
  onAfterUndoRedo,
  activeCompPath,
  forceReloadSdkSession,
}: UseEditHistoryActionsOptions) {
  const notice = useHistoryRefusalNotice({
    projectId,
    showToast,
    replaceToast,
    dismissToastsSaying,
  });
  const readHistoryFile = useCallback(
    (path: string): Promise<string> =>
      path === STUDIO_MOTION_PATH ? readOptionalProjectFile(path) : readProjectFile(path),
    [readOptionalProjectFile, readProjectFile],
  );
  const serializeHistoryFiles = useCallback(
    <T>(paths: readonly string[], task: () => Promise<T>) =>
      serializeStudioFileMutations(writeProjectFile, paths, task),
    [writeProjectFile],
  );

  const apply = useCallback(
    async (direction: "undo" | "redo") => {
      const noun = direction === "undo" ? "Undo" : "Redo";
      const stepId = notice.begin();
      if (direction === "undo" && cancelNewestStudioWaitingPress())
        return notice.settle(stepId, null);
      // An edit still saving is newer than any step this tab predicts, so it paints back first.
      const pendingEditShown = direction === "undo" ? paintBackNewestStudioPendingEdit() : null;
      const predicted = pendingEditShown ? null : (editHistory.predict?.(direction) ?? null);
      const predictedShown = predicted ? (showHistoryRestoreNow?.(predicted.files) ?? null) : null;
      const shownLanded = predictedShown ? beginStudioShownRestore() : null;
      const putBack = predictedShown ?? pendingEditShown?.showAgain;
      const claimedAfter =
        pendingEditShown?.claimsAtBegin ??
        (direction === "undo" && hasStudioPendingEdits() ? editHistory.claims?.() : undefined);
      let result: HistoryResult = { ok: false, reason: "failed" };
      let serverSteppedShown = false;
      let revertIsTheUndo = false;
      try {
        await waitForPendingDomEditSaves();
        revertIsTheUndo = Boolean(pendingEditShown && !(await pendingEditShown.landed()));
        if (revertIsTheUndo) return notice.settle(stepId, null);
        result = await editHistory[direction]({
          readFile: readHistoryFile,
          serialize: serializeHistoryFiles,
          claimedAfter,
        });
        const stepped = Boolean(result.ok && result.label);
        const editClaimed =
          pendingEditShown !== null &&
          (editHistory.claims?.() ?? 0) > pendingEditShown.claimsAtBegin;
        serverSteppedShown = predictedShown
          ? stepped && result.undoes === predicted?.id
          : stepped && editClaimed;
      } finally {
        if (putBack && !serverSteppedShown && !revertIsTheUndo) putBack();
        shownLanded?.();
      }
      if (!result.ok && result.reason === "content-mismatch") {
        const paths = result.paths?.join(", ");
        const why = result.writer
          ? `${result.writer} changed ${paths}.`
          : `${paths} changed since that edit.`;
        notice.settle(stepId, { message: `Can't ${direction}: ${why}`, tone: "info" });
        return;
      }
      if (!result.ok && result.reason === "held-elsewhere" && result.message) {
        notice.settle(stepId, { message: result.message, tone: "error" });
        return;
      }
      if (!result.ok && result.reason === "failed") {
        showToast(`${noun} failed: ${result.message}`, "error");
        return;
      }
      if (result.ok) notice.settle(stepId, null);
      if (result.ok && result.label) {
        const files =
          serverSteppedShown && predictedShown
            ? fromShown(result.files, predicted!.files)
            : result.files;
        const restore = { paths: result.paths, files, revision: result.revision };
        onAfterUndoRedo?.(restore);
        if (activeCompPath && result.paths?.includes(activeCompPath)) {
          forceReloadSdkSession?.();
        }
        await syncHistoryPreviewAfterApply(restore);
        showToast(result.label, "info");
      }
    },
    [
      editHistory,
      readHistoryFile,
      notice,
      showToast,
      syncHistoryPreviewAfterApply,
      showHistoryRestoreNow,
      waitForPendingDomEditSaves,
      serializeHistoryFiles,
      onAfterUndoRedo,
      activeCompPath,
      forceReloadSdkSession,
    ],
  );

  const step = useCallback(
    (direction: "undo" | "redo") =>
      trackHistoryStep(
        writeProjectFile,
        whileScriptWrites(async () => {
          frameFactsChanged("history");
          try {
            return await apply(direction);
          } finally {
            frameFactsChanged("history");
          }
        }),
      ),
    [apply, writeProjectFile],
  );
  const undo = useCallback(() => step("undo"), [step]);
  const redo = useCallback(() => step("redo"), [step]);
  const stepped = useCallback(() => notice.settle(notice.begin(), null), [notice]);
  return useMemo(() => ({ undo, redo, stepped }), [undo, redo, stepped]);
}

function fromShown(files: RestoreFiles | undefined, shown: RestoreFiles) {
  if (!files) return files;
  return Object.fromEntries(
    Object.entries(files).map(([path, f]) => [
      path,
      { previous: shown[path]?.restored ?? f.previous, restored: f.restored },
    ]),
  );
}
