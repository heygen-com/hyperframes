import { noteHostFileWrite, studioFileRevision } from "../utils/studioFileVersion";
import { useCallback, useRef, useState } from "react";
import { useMountEffect } from "./useMountEffect";
import {
  installStudioManualEditSeekReapply,
  reapplyPositionEditsAfterSeek,
} from "../components/editor/manualEdits";
import {
  afterStudioManualEditGestures,
  isStudioManualEditGestureLiveIn,
} from "../components/editor/manualEditGesture";
import { STUDIO_MOTION_PATH } from "../components/editor/studioMotion";
import { gestureDocumentOf } from "../components/editor/previewSelection";
import { markScenesStale } from "../player/sceneSwap";
import {
  createDomEditSaveQueue,
  type DomEditSaveDrainResult,
  type DomEditSaveQueueOpenEvent,
} from "../utils/domEditSaveQueue";
import {
  flushStudioPendingEdits,
  hasStudioPendingEdits,
  studioEditPutBack,
  type StudioPendingEditsDrainResult,
} from "../utils/studioPendingEdits";
import { trackStudioEvent } from "../utils/studioTelemetry";
import {
  applyUndoRestoreToPreview,
  readUndoNestedFiles,
  showRestoreInPlace,
  type RestoreFiles,
} from "../utils/gsapUndoRestore";
import { settleNestedReads } from "../utils/gsapSoftReload";
import { removeUndoneClips } from "./removeUndoneClips";
import { readProjectFileContent } from "../utils/studioFileHistory";
import { usePlayerStore } from "../player";
import {
  syncStoredAutomationFromFrame,
  syncStoredAutomationFromPreview,
} from "../player/lib/automationStoreSync";
import type { RecordEditInput } from "../utils/studioFileHistory";

/** The restore payload the undo/redo preview-sync consumes (from the history store). */
interface HistoryPreviewRestore {
  paths?: string[];
  files?: RestoreFiles;
  revision?: number;
}

// ── Types ──

export interface UsePreviewPersistenceParams {
  showToast: (message: string, tone?: "error" | "info") => void;
  readOptionalProjectFile: (path: string) => Promise<string>;
  writeProjectFile: (path: string, content: string) => Promise<void>;
  recordEdit: (entry: RecordEditInput) => Promise<void>;
  previewIframeRef: React.MutableRefObject<HTMLIFrameElement | null>;
  activeCompPathRef: React.MutableRefObject<string | null>;
  /** Called to reload the preview after undo/redo or external file changes. */
  reloadPreview: () => void;
}

function saveQueuePaused(event: DomEditSaveQueueOpenEvent): string {
  trackStudioEvent("save_queue_paused", {
    source: "dom_edit",
    ...event.errorCodes,
    status_code: event.statusCode,
    consecutive_failures: event.consecutiveFailures,
  });
  return event.statusCode === 409
    ? "Save paused: this file changed elsewhere. Reload and review the latest version before reapplying your edit."
    : "Auto-save is paused. Check your connection.";
}

function readIframeDocument(iframe: HTMLIFrameElement): Document | null {
  try {
    return iframe.contentDocument;
  } catch {
    return null;
  }
}

function installManualEditReapply(iframe: HTMLIFrameElement): void {
  const reapply = () => {
    const doc = readIframeDocument(iframe);
    if (doc) reapplyPositionEditsAfterSeek(doc);
  };
  const install = () => {
    reapply();
    if (iframe.contentWindow) installStudioManualEditSeekReapply(iframe.contentWindow, reapply);
  };
  const win = iframe.contentWindow;
  install();
  win?.requestAnimationFrame?.(install);
  for (const delayMs of [80, 250, 500, 1000, 2000]) {
    win?.setTimeout?.(install, delayMs);
  }
}

export async function drainStudioSaveQueues(
  flushPendingFields: () => Promise<StudioPendingEditsDrainResult>,
  waitForDomQueue: () => Promise<DomEditSaveDrainResult>,
): Promise<StudioPendingEditsDrainResult | DomEditSaveDrainResult> {
  const pending = await flushPendingFields();
  if (pending.status === "clean") return waitForDomQueue();
  if (pending.status !== "failed" || !studioEditPutBack(pending.error)) return pending;
  const queue = await waitForDomQueue();
  return queue.status === "clean" ? pending : queue;
}

// fallow-ignore-next-line complexity
async function clearLegacyStudioMotionFile(
  readOptionalProjectFile: (path: string) => Promise<string>,
  writeProjectFile: (path: string, content: string) => Promise<void>,
): Promise<void> {
  const content = await readOptionalProjectFile(STUDIO_MOTION_PATH).catch(() => null);
  if (!content) return;
  try {
    const parsed = JSON.parse(content) as { motions?: unknown[] };
    if (!Array.isArray(parsed.motions) || parsed.motions.length === 0) return;
  } catch {
    return;
  }
  await writeProjectFile(STUDIO_MOTION_PATH, JSON.stringify({ version: 1, motions: [] })).catch(
    () => {},
  );
}

// ── Hook ──

const projectFileReader = (projectId: string | null) => (path: string) =>
  projectId
    ? readProjectFileContent(projectId, path)
    : Promise.reject(new Error("No project is open to read nested files from."));

// Undo never repaints under a live gesture; the preview reloads once the last one ends.
function heldPreviewDoc(iframe: HTMLIFrameElement | null) {
  const doc = gestureDocumentOf(iframe);
  return doc && isStudioManualEditGestureLiveIn(doc) ? doc : null;
}

function beginHistoryRestore(
  restore: HistoryPreviewRestore,
  iframe: HTMLIFrameElement | null,
  activeCompPath: string | null,
) {
  // Else a page that was already loading would still land, with what the step took out.
  const revision = restore.revision ?? studioFileRevision();
  if (restore.files) noteHostFileWrite();
  // A gesture holds the picture, but the selection must already reflect the restored file.
  removeUndoneClips(heldPreviewDoc(iframe) ? null : iframe, activeCompPath, restore.files);
  return revision;
}

export function usePreviewPersistence({
  showToast,
  readOptionalProjectFile: _readOptionalProjectFile,
  writeProjectFile: _writeProjectFile,
  recordEdit: _recordEdit,
  previewIframeRef,
  activeCompPathRef,
  reloadPreview,
}: UsePreviewPersistenceParams) {
  void _recordEdit;

  const [domEditSaveQueuePaused, setDomEditSaveQueuePaused] = useState<string | null>(null);

  const domTextCommitVersionRef = useRef(0);
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;
  const domEditSaveQueueRef = useRef<ReturnType<typeof createDomEditSaveQueue> | null>(null);
  const applyStudioManualEditsToPreviewRef = useRef<
    (iframe?: HTMLIFrameElement | null) => Promise<void>
  >(async () => {});

  if (!domEditSaveQueueRef.current) {
    domEditSaveQueueRef.current = createDomEditSaveQueue({
      onOpen: (event) => {
        const message = saveQueuePaused(event);
        setDomEditSaveQueuePaused(message);
        showToastRef.current(message, "error");
      },
      onReset: () => {
        setDomEditSaveQueuePaused(null);
      },
    });
  }

  // ── Queue / drain helpers ──

  const queueDomEditSave = useCallback(<T>(save: () => Promise<T>): Promise<T> => {
    return domEditSaveQueueRef.current?.enqueue(save) ?? save();
  }, []);

  const drainPendingDomEditSaves = useCallback((options?: { leaveTextEditsOpen: boolean }) => {
    const flush = () => flushStudioPendingEdits(options);
    return drainStudioSaveQueues(flush, async () => {
      return (await domEditSaveQueueRef.current?.waitForIdle()) ?? { status: "clean" as const };
    });
  }, []);

  const waitForPendingDomEditSaves = useCallback(async (): Promise<void> => {
    const result = await drainPendingDomEditSaves();
    if (result.status !== "clean") throw result.error;
  }, [drainPendingDomEditSaves]);

  const settlePendingEdits = useCallback(async (): Promise<void> => {
    const queued = domEditSaveQueueRef.current?.waitForIdle();
    await flushStudioPendingEdits({ onlyCurrent: true });
    await queued;
  }, []);

  const resetDomEditSaveQueueBreaker = useCallback(() => {
    domEditSaveQueueRef.current?.reset();
    setDomEditSaveQueuePaused(null);
  }, []);

  useMountEffect(() => () => {
    domEditSaveQueueRef.current?.destroy();
  });

  // ── Apply manual edits (HTML-baked — install seek hooks) ──
  // reapplyPositionEditsAfterSeek now also handles motion reapply from DOM attributes.

  const applyCurrentStudioManualEditsToPreview = useCallback(
    (iframe: HTMLIFrameElement | null = previewIframeRef.current) => {
      if (!iframe) return;
      if (!readIframeDocument(iframe)) return;
      installManualEditReapply(iframe);
    },
    [previewIframeRef],
  );

  const applyStudioManualEditsToPreview = useCallback(
    async (iframe: HTMLIFrameElement | null = previewIframeRef.current) => {
      applyCurrentStudioManualEditsToPreview(iframe);
    },
    [applyCurrentStudioManualEditsToPreview, previewIframeRef],
  );
  applyStudioManualEditsToPreviewRef.current = applyStudioManualEditsToPreview;

  // ── Sync preview after undo/redo ──

  const syncHistoryPreviewAfterApply = useCallback(
    async (restore: HistoryPreviewRestore) => {
      const revision = beginHistoryRestore(
        restore,
        previewIframeRef.current,
        activeCompPathRef.current,
      );
      // Prefer an in-place soft reload when only the active comp's element attributes,
      // inline style or GSAP script changed: a full iframe remount blanks the frame and
      // re-flashes the WebGL context. applyUndoRestoreToPreview syncs the reverted
      // attributes onto the live DOM and re-runs the timeline at the SAME playhead,
      // falling back to reloadPreview for anything structural (split/delete undo),
      // multi-file, sub-comp, or a permanent soft-reload failure.
      const nestedFiles = await settleNestedReads(
        readUndoNestedFiles(
          previewIframeRef.current,
          activeCompPathRef.current,
          restore.files,
          projectFileReader(usePlayerStore.getState().timelineProjectId),
        ),
      );
      const held = heldPreviewDoc(previewIframeRef.current);
      if (held) {
        const paths = restore.paths ?? Object.keys(restore.files ?? {});
        afterStudioManualEditGestures(held, () => {
          markScenesStale(previewIframeRef.current, paths);
          reloadPreview();
        });
        return;
      }
      const strategy = applyUndoRestoreToPreview(
        previewIframeRef.current,
        activeCompPathRef.current,
        restore.files,
        usePlayerStore.getState().currentTime,
        reloadPreview,
        nestedFiles,
        revision,
      );
      if (strategy === "full") return;
      // A soft restore patched the reverted attributes onto the live preview, but the
      // player store keeps its own copy and that copy is what the automation lanes
      // draw — so without this an undone envelope edit stayed invisible until a
      // reload. The full path above waits for the reloaded preview to report instead.
      syncStoredAutomationFromFrame(previewIframeRef.current);
    },
    [previewIframeRef, activeCompPathRef, reloadPreview],
  );

  // A restore the server has not confirmed yet: in place now, or not at all. A GSAP script re-run is not
  // synchronous, and a pending save would land under it.
  const showHistoryRestoreNow = useCallback(
    (files: RestoreFiles): (() => void) | null => {
      if (
        !domEditSaveQueueRef.current?.isIdle() ||
        hasStudioPendingEdits() ||
        heldPreviewDoc(previewIframeRef.current)
      )
        return null;
      const iframe = previewIframeRef.current;
      const now = () => usePlayerStore.getState().currentTime;
      const putBack = showRestoreInPlace(iframe, activeCompPathRef.current, files, now());
      if (!putBack) return null;
      return () => {
        if (!heldPreviewDoc(previewIframeRef.current) && putBack(now()))
          syncStoredAutomationFromPreview(iframe?.contentDocument ?? null);
        else void syncHistoryPreviewAfterApply({ paths: Object.keys(files) });
      };
    },
    [previewIframeRef, activeCompPathRef, syncHistoryPreviewAfterApply],
  );

  // ── Migrate legacy studio-motion.json ──
  // Projects that used the old JSON-file approach may still have a populated
  // studio-motion.json in the project's .hyperframes folder. The studio no longer reads it, but
  // the legacy render-script injection in `preview.ts` / `vite.studioMotion.ts`
  // could still fire alongside the new seek-reapply runtime. Empty the file so
  // the legacy codepath no-ops.
  useMountEffect(() => {
    void clearLegacyStudioMotionFile(_readOptionalProjectFile, _writeProjectFile);
  });

  return {
    domTextCommitVersionRef,
    domEditSaveQueueRef,
    applyStudioManualEditsToPreviewRef,
    queueDomEditSave,
    drainPendingDomEditSaves,
    waitForPendingDomEditSaves,
    settlePendingEdits,
    domEditSaveQueuePaused,
    resetDomEditSaveQueueBreaker,
    applyCurrentStudioManualEditsToPreview,
    applyStudioManualEditsToPreview,
    syncHistoryPreviewAfterApply,
    showHistoryRestoreNow,
  };
}
