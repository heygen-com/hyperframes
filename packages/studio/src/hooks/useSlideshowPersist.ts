import type { EditingFile } from "../utils/studioHelpers";
import { resolveMasterCompositionPath } from "../utils/studioUrlState";
import { useEffect, useMemo, useState } from "react";
import type { Composition } from "@hyperframes/sdk";
import type { SlideshowManifest } from "@hyperframes/core/slideshow";
import type { PublishSdkSession } from "../utils/sdkCutover";
import { persistSlideshowManifest } from "../utils/setSlideshowManifest";
import type { RecordEditInput } from "../utils/studioFileHistory";
import { openTrackedStudioEdit } from "../utils/studioPendingEdits";

export interface UseSlideshowPersistParams {
  baseline?: { html: string | null };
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
  const baseline = useMemo(() => ({ html, path, projectId }), [html, path, projectId]);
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
        const originalContent = await readProjectFile(path);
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
