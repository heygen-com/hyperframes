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
  type ReleaseBlocker,
} from "./projectHistory.js";
export { HistoryRefusedError, REFUSAL_REASONS, type RefusalReason } from "./historyRefused.js";
export type { NamedUndoRefusal } from "./namedUndo.js";
export { reclaimUncopiedBlobs, type ReclaimedHistory } from "./reclaimUncopied.js";
export { isUncopiedMedia } from "./uncopied.js";
export { isNameTakenSince, isUndo, onlyPutIn } from "./historyLog.js";
export {
  HistoryBusyError,
  liveHolder,
  lockBusyOnWindows,
  mayStillHold,
  namesLiveOwner,
  servedHistoryUrl,
  takeHistoryOwnership,
} from "./ownerLock.js";
export {
  createHeldHistory,
  type HeldHistory,
  type HeldHistoryOptions,
  type HistoryState,
} from "./heldHistory.js";
export {
  HELD_ELSEWHERE_MESSAGE,
  HISTORY_HELD_ELSEWHERE,
  type HistoryHeldElsewhere,
} from "./heldElsewhere.js";
export { onRestoredInPlace, type InPlaceOutcome } from "./blobStore.js";
export { HistoryIdError, isHistoryId, recordedHistoryDir } from "./historyId.js";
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
export { hashInStretches } from "./blobStore.js";
export { READ_BEFORE_ANSWER_BYTES, filesLeftAt } from "./leftReads.js";

export { registerRenderOutput } from "../helpers/renderOutputs.js";

export { retainSnapshotOutput } from "./snapshotRuns.js";
