import type { EditingFile } from "../utils/studioHelpers";
import { resolveMasterCompositionPath } from "../utils/studioUrlState";
import { useEffect, useMemo, useState } from "react";
import type { Composition } from "@hyperframes/sdk";
import type { SlideshowManifest } from "@hyperframes/core/slideshow";
import type { PublishSdkSession } from "../utils/sdkCutover";
import { persistSlideshowManifest, slideshowChanged } from "../utils/setSlideshowManifest";
import type { RecordEditInput } from "../utils/studioFileHistory";
import { openTrackedStudioEdit } from "../utils/studioPendingEdits";

export interface DeckBaseline {
  html: string | null;
  draft?: { manifest: SlideshowManifest; failed: boolean };
  report?: (failed: boolean) => void;
  key: string;
  pending: Map<string, DeckBaseline>;
}

export interface UseSlideshowPersistParams {
  baseline?: DeckBaseline;
  sdkSession: Composition | null;
  activeCompPath: string | null;
  readProjectFile: (path: string) => Promise<string>;
  writeProjectFile: (path: string, content: string) => Promise<void>;
  recordEdit: (entry: RecordEditInput) => Promise<void>;
  reloadPreview: () => void;
  /** Publish a fully persisted candidate SDK session. */
  publishSdkSession?: PublishSdkSession;
  /**
   * When provided, rapid writes with the same key coalesce through the
   * save-queue infra (via recordEdit's coalesceKey) so back-to-back persists
   * collapse to a single undo entry rather than polluting history.
   * Pass e.g. `"slideshow-notes:" + activeCompPath` for the notes path.
   */
  coalesceKey?: string;
}

export function useActiveDeck({
  activeCompPath,
  compositions,
  editingFile,
  readProjectFile,
  projectId,
  refreshKey,
}: Pick<UseSlideshowPersistParams, "activeCompPath" | "readProjectFile"> & {
  compositions: string[];
  editingFile: EditingFile | null;
  projectId: string | null;
  refreshKey: number;
}) {
  const path = activeCompPath ?? resolveMasterCompositionPath(compositions);
  const source = editingFile?.path === path ? editingFile.content : null;
  const [loaded, setLoaded] = useState<{
    path: string;
    projectId: string | null;
    html: string;
  } | null>(null);
  useEffect(() => {
    if (!path || source !== null) {
      setLoaded(null);
      return;
    }
    setLoaded((last) => (last?.path === path && last.projectId === projectId ? last : null));
    let current = true;
    void readProjectFile(path).then(
      (html) => {
        if (current) setLoaded({ path, projectId, html });
      },
      () => {
        if (current) setLoaded(null);
      },
    );
    return () => {
      current = false;
    };
  }, [path, projectId, readProjectFile, refreshKey, source]);
  const disk = loaded?.path === path && loaded.projectId === projectId ? loaded.html : null;
  const html = source ?? disk;
  const [pending] = useState(() => new Map<string, DeckBaseline>());
  const baseline = useMemo<DeckBaseline>(() => {
    const key = JSON.stringify([projectId, path]);
    const saved = pending.get(key);
    if (saved && !(saved.draft?.failed && html !== null && slideshowChanged(saved.html, html)))
      return saved;
    return { html, key, pending };
  }, [html, path, projectId, pending]);
  useEffect(() => {
    const old = pending.get(baseline.key);
    if (old?.draft?.failed && old !== baseline && html !== null) pending.delete(baseline.key);
  }, [baseline, pending, html]);
  return { path, html, baseline };
}

export function useSlideshowPersist({
  baseline,
  sdkSession,
  activeCompPath,
  readProjectFile,
  writeProjectFile,
  recordEdit,
  reloadPreview,
  publishSdkSession,
  coalesceKey,
}: UseSlideshowPersistParams): (manifest: SlideshowManifest) => Promise<void> {
  return useMemo(
    () => (manifest: SlideshowManifest) =>
      openTrackedStudioEdit(async (editIds) => {
        if (!sdkSession || !activeCompPath) throw new Error("No active slideshow");
        const path = activeCompPath;
        const originalContent = baseline?.html ?? (await readProjectFile(path));
        const draft = { manifest, failed: false };
        if (baseline) {
          baseline.draft = draft;
          baseline.pending.set(baseline.key, baseline);
        }
        await persistSlideshowManifest({
          manifest,
          baseline,
          originalContent,
          targetPath: path,
          deps: {
            editHistory: { recordEdit },
            writeProjectFile,
            refresh: (after) => {
              if (baseline) baseline.html = after;
              reloadPreview();
            },
            reloadPreview,
            readProjectFile,
            publishSession: publishSdkSession,
          },
          coalesceKey,
          editIds,
        })
          .catch((error: unknown) => {
            draft.failed = true;
            throw error;
          })
          .finally(() => {
            if (baseline?.draft !== draft) return;
            baseline.report?.(draft.failed);
            if (!draft.failed) {
              baseline.pending.delete(baseline.key);
              delete baseline.draft;
            }
          });
      }),
    [
      baseline,
      sdkSession,
      activeCompPath,
      readProjectFile,
      writeProjectFile,
      recordEdit,
      reloadPreview,
      publishSdkSession,
      coalesceKey,
    ],
  );
}
