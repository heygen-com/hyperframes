export { createStudioApi, type StudioApiOptions } from "./createStudioApi.js";
export {
  refuseServiceWorkerScripts,
  serviceWorkerScriptFetch,
} from "./helpers/serviceWorkerScripts.js";
export {
  PREVIEW_ALLOWED_HOSTS_ENV,
  previewAllowedHostsFromEnv,
} from "./helpers/requestIdentity.js";
export { carriesOAuthReturn, inertRefusal, refuseOAuthReturn } from "./helpers/inertRefusal.js";
export { refusedFramePage } from "./helpers/previewErrorPage.js";
export { MAX_UPLOAD_BYTES } from "./routes/files.js";
export {
  renderDirectoryMetadata,
  renderMetadataPath,
  removeRenderArtifacts,
} from "./helpers/renderArtifactFs.js";
export { readRenderDirectoryStats } from "./helpers/renderDirectoryStats.js";
export type { RenderDirectoryStats } from "./helpers/renderDirectoryStats.js";
export {
  createProjectSignature,
  createProjectSignatureAsync,
  affectsProjectSignature,
  STUDIO_SIGNATURE_MANIFEST_PATHS,
} from "./helpers/projectSignature.js";
export { compositionsAffectedBy } from "./helpers/compositionInputs.js";
export { affectsPreview, previewAffected } from "./helpers/previewReads.js";
export * from "./history/index.js";
export { cleanupProxyCache } from "./helpers/proxyCache.js";
export { CACHE_DIR_NAME as PROXY_CACHE_DIR_NAME } from "./helpers/proxyTranscoder.js";
export type {
  StudioApiAdapter,
  StudioRefusal,
  StudioRefusalWhy,
  ResolvedProject,
  RenderJobState,
  MediaProcessingJobState,
  LintResult,
  StudioSelectionResponse,
  StudioSelectionSnapshot,
  StudioSelectionTextField,
} from "./types.js";
export { isSafePath, walkDir } from "./helpers/safePath.js";
export type { RenderRange } from "./helpers/renderRange.js";
export { stampProjectHfIds, stampProjectHfIdsAsync } from "./helpers/hfIdPersist.js";
export {
  patchElementInHtml,
  splitElementInHtml,
  splitElementInDocument,
  trimElementInHtml,
  removeElementFromHtml,
  removeElementsFromDocument,
  findTargetElement,
  parseSourceDocument,
  serializeSourceDocument,
  dedupeClonedCompositionId,
  type PatchOperation,
  type SourceMutationTarget,
} from "./helpers/sourceMutation.js";
export { duplicateElementInHtml, type DuplicateElementResult } from "./helpers/duplicateElement.js";
export {
  applyFileMutations,
  type AppliedFileMutation,
  type FileMutationInput,
} from "./helpers/applyFileMutations.js";
export type { PreviewApiAdapter, PreviewBuildStep } from "./helpers/mediaProxyPreview.js";
export { PREVIEW_BUNDLE_OPTIONS } from "./routes/preview.js";
export { PREVIEW_STREAM_HEADER } from "./helpers/streamPreviewShell.js";
export { createPreviewDocumentStore } from "./helpers/previewDocumentStore.js";
export { getMimeType, MIME_TYPES } from "./helpers/mime.js";
export { decodeWellFormedEscapes, requestSubPath } from "./helpers/requestSubPath.js";
export { originForListeningAddress } from "./helpers/serverOrigin.js";
export { MAX_OPEN_MEDIA_RANGE_BYTES, openRangeEnd } from "./helpers/mediaRange.js";
export {
  consumeFileWriteReceipt,
  identifyFileWrite,
  fileContentVersion,
  DELETED_VERSION,
  settledFileTag,
  type FileWriteReceipt,
} from "./helpers/fileVersion.js";
export { buildSubCompositionHtml } from "./helpers/subComposition.js";
export { captureLoadGrant, grantCaptureLoads } from "./helpers/captureLoads.js";
export {
  clearElementScreenshotIsolation,
  getElementScreenshotClip,
  type ScreenshotClip,
  thumbnailSeekReadyInBrowser,
} from "./helpers/screenshotClip.js";
export {
  thumbnailDeviceScaleFactor,
  thumbnailLoadLimitMs,
  type ThumbnailOutputDimensions,
} from "./helpers/thumbnailOutput.js";
export {
  createBackgroundRemovalJob,
  type BackgroundRemovalRender,
} from "./helpers/backgroundRemovalJob.js";
export {
  STUDIO_MANUAL_EDITS_PATH,
  createStudioManualEditsRenderBodyScript,
  createStudioPositionSeekReapplyScript,
  type StudioManualEditsRenderScriptOptions,
} from "./helpers/manualEditsRenderScript.js";
export {
  STUDIO_MOTION_PATH,
  createStudioMotionRenderBodyScript,
  type StudioMotionRenderScriptOptions,
} from "./helpers/studioMotionRenderScript.js";
export type {
  LocalShareAudience,
  LocalShareSpace,
  LocalShareState,
  LocalShareJob,
  LocalShareSnapshot,
  LocalShareAction,
  LocalShareInteraction,
} from "./localShare.js";
