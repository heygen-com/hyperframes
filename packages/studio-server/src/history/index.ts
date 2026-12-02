export {
  DEFAULT_HISTORY_ROOT,
  openProjectHistory,
  readProjectHistory,
  MAX_WINDOW_IDLE_MS,
  UNDO_MODES,
  type UndoMode,
  type ClosedWindow,
  type ProjectHistory,
  type ProjectHistoryOptions,
  type ProjectHistoryView,
  type HistoryListItem,
  type HistoryResult,
  type HistoryWindow,
  HistoryClosedError,
} from "./projectHistory.js";
export { HistoryRefusedError, REFUSAL_REASONS, type RefusalReason } from "./historyRefused.js";
export { reclaimUncopiedBlobs, type ReclaimedHistory } from "./reclaimUncopied.js";
export { isUncopiedMedia } from "./uncopied.js";
export { HistoryBusyError } from "./ownerLock.js";
export { onRestoredInPlace, type InPlaceOutcome } from "./blobStore.js";
export { HistoryIdError, isHistoryId } from "./historyId.js";
export { historyCache } from "./historyCache.js";
export {
  KEEP_GONE_PROJECT_HISTORY_MS,
  LOW_DISK_FREE_BYTES,
  listProjectHistories,
  pruneGoneProjectHistories,
  type ProjectHistoryRecord,
  type PrunedHistory,
} from "./pruneHistories.js";
export {
  GLOBAL_HISTORY_CAP_BYTES,
  GLOBAL_HISTORY_FREE_SHARE,
  STALE_PROJECT_AGE_MS,
  computeGlobalHistoryCap,
  pruneHistoryToGlobalCap,
  type GlobalCapOptions,
  type GlobalCapResult,
  type TrimmedHistory,
} from "./globalHistoryCap.js";
export {
  START as HISTORY_START,
  type HistoryEntry,
  type HistoryTarget,
  type HistoryEntrySide,
  type HistoryFileChange,
  type HistoryWho,
} from "./historyLog.js";

export {
  beginArtifactCapture,
  forgetRecordedArtifacts,
  recordArtifact,
  recordArtifacts,
  artifactDirectory,
  finishSnapshotRun,
  type ArtifactCapture,
  type ArtifactInput,
  type ArtifactRecord,
  type VideoState,
  recordRenderSuccess,
  type RenderRecord,
} from "./videoState.js";

export { registerRenderOutput } from "../helpers/renderOutputs.js";

export { retainSnapshotOutput } from "./snapshotRuns.js";
