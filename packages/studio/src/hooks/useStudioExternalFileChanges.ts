import { useCallback, useEffect, type MutableRefObject } from "react";
import { usePlayerStore } from "../player/store/playerStore";
import { revisionKey } from "../player/store/thumbnailSlice";
import {
  deleteExternalConflictSnapshot,
  loadExternalConflictSnapshot,
  persistExternalConflictSnapshot,
  persistExternalFailureSnapshot,
} from "../utils/externalConflictStorage";
import { studioEditPutBack } from "../utils/studioPendingEdits";
import { readFileChangeField, readStudioFileChangePath } from "../components/editor/manualEdits";
import { onExternalFileChange } from "./fileChangeFanout";
import { readProjectFileContent } from "../utils/studioFileHistory";
import { setTextEditFiles } from "./savedText";
import { createSettledPaths } from "./settledPaths";
import { notifyExternalFileReload } from "./externalFileReloadBus";
import { useExternalFileChangeCoordinator } from "./useExternalFileChangeCoordinator";
import type { useFileManager } from "./useFileManager";
import type { usePreviewPersistence } from "./usePreviewPersistence";

type FileManager = Pick<
  ReturnType<typeof useFileManager>,
  | "editingFile"
  | "flushPendingSourceSave"
  | "discardPendingSourceSave"
  | "getPendingSourceCandidate"
  | "overwriteExternalConflict"
  | "readProjectFile"
  | "updateEditingFileContent"
  | "refreshFileTree"
>;

type PreviewPersistence = Pick<
  ReturnType<typeof usePreviewPersistence>,
  "drainPendingDomEditSaves" | "resetDomEditSaveQueueBreaker"
>;

const QUIET_AFTER_LAST_WRITE_MS = 1000;

interface UseStudioExternalFileChangesOptions {
  projectId: string | null;
  activeCompPath: string | null;
  masterCompPath: string | null;
  fileManager: FileManager;
  previewPersistence: PreviewPersistence;
  pendingTimelineEditPathRef: MutableRefObject<Set<string>>;
  reloadPreview: () => void;
  onOutsideChange?: () => void;
}

/** Connects the app's save queues, recovery storage, and reload surfaces to one owner. */
export function useStudioExternalFileChanges({
  projectId,
  activeCompPath,
  masterCompPath,
  fileManager,
  previewPersistence,
  pendingTimelineEditPathRef,
  reloadPreview,
  onOutsideChange,
}: UseStudioExternalFileChangesOptions) {
  const { flushPendingSourceSave, discardPendingSourceSave } = fileManager;
  const { drainPendingDomEditSaves, resetDomEditSaveQueueBreaker } = previewPersistence;
  const bumpThumbnailRevisions = usePlayerStore((state) => state.bumpThumbnailRevisions);
  const onAcceptedPersistedFileChange = useCallback(
    (_path: string, affectedCompositions: readonly string[] | null) => {
      onOutsideChange?.();
      bumpThumbnailRevisions(affectedCompositions);
    },
    [bumpThumbnailRevisions, onOutsideChange],
  );
  useEffect(() => {
    const versions = new Map<string, string | null>();
    const settled = createSettledPaths(QUIET_AFTER_LAST_WRITE_MS, bumpThumbnailRevisions);
    const stop = onExternalFileChange((payload) => {
      const path = readStudioFileChangePath(payload);
      const from = readFileChangeField(payload, "projectId");
      if (!path || /\.html?$/i.test(path) || (from && from !== projectId)) return;
      const version = readFileChangeField(payload, "version");
      if (version && versions.get(path) === version) return;
      if (path === ".") {
        versions.clear();
        bumpThumbnailRevisions(["."]);
        return;
      }
      versions.set(path, version);
      settled.add(revisionKey(path));
    });
    return () => {
      stop();
      settled.clear();
      bumpThumbnailRevisions(["."]);
    };
  }, [bumpThumbnailRevisions, projectId]);
  useEffect(() => {
    if (!projectId) return undefined;
    const read = (path: string) => readProjectFileContent(projectId, path);
    return setTextEditFiles({ read, activeCompPath });
  }, [projectId, activeCompPath]);
  const drainPendingChanges = useCallback(async () => {
    const source = await flushPendingSourceSave();
    if (source.status !== "clean") return source;
    const drained = await drainPendingDomEditSaves({ leaveTextEditsOpen: true });
    return drained.status === "failed" && studioEditPutBack(drained.error)
      ? { status: "clean" as const }
      : drained;
  }, [drainPendingDomEditSaves, flushPendingSourceSave]);

  const discardPendingChanges = useCallback(() => {
    discardPendingSourceSave();
    resetDomEditSaveQueueBreaker();
  }, [discardPendingSourceSave, resetDomEditSaveQueueBreaker]);

  return useExternalFileChangeCoordinator({
    projectId,
    activeCompPath,
    recoveryFilePath: fileManager.editingFile?.path ?? activeCompPath ?? masterCompPath,
    pendingTimelineEditPathRef,
    drainPendingChanges,
    getPendingCandidate: fileManager.getPendingSourceCandidate,
    discardPendingChanges,
    reloadPreview,
    reloadSdkSession: notifyExternalFileReload,
    persistConflictSnapshot: persistExternalConflictSnapshot,
    persistFailureSnapshot: persistExternalFailureSnapshot,
    loadConflictSnapshot: loadExternalConflictSnapshot,
    deleteConflictSnapshot: deleteExternalConflictSnapshot,
    overwriteConflict: fileManager.overwriteExternalConflict,
    readProjectFile: fileManager.readProjectFile,
    onUseExternalFile: fileManager.updateEditingFileContent,
    resetSaveQueues: resetDomEditSaveQueueBreaker,
    onAcceptedPersistedFileChange,
    refreshFileTree: fileManager.refreshFileTree,
  });
}
