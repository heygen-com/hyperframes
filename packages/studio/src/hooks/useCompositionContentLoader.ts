import type { EditingFile } from "../utils/studioHelpers";
import { buildProjectApiPath } from "../utils/projectRouting";
import { useCallback, useEffect, useRef } from "react";
import { studioApiFetch } from "../utils/studioApiFetch";

/**
 * Loads a composition file's content for the source editor when a composition
 * is selected. Content stays null until the fetch resolves — the source editor
 * must not mount on a null-content file, or its autosave would overwrite the
 * real file with an empty document. Load failures surface as an error toast
 * instead of silently rendering an empty (and autosave-armed) editor.
 */
export function useCompositionContentLoader({
  projectId,
  setEditingFile,
  setActiveCompPath,
  showToast,
}: {
  projectId: string | null;
  setEditingFile: React.Dispatch<React.SetStateAction<EditingFile | null>>;
  setActiveCompPath: (path: string | null) => void;
  showToast: (message: string, tone?: "error" | "info") => void;
}) {
  const latestRequestRef = useRef(0);
  // Undefined while unmounted; StrictMode remounts restore it, keeping a mount-time load current.
  const mountedForProjectRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    mountedForProjectRef.current = projectId;
    return () => {
      mountedForProjectRef.current = undefined;
    };
  }, [projectId]);

  return useCallback(
    (comp: string) => {
      if (!projectId) return;
      const requestId = ++latestRequestRef.current;
      const isCurrent = () =>
        latestRequestRef.current === requestId && mountedForProjectRef.current === projectId;
      setActiveCompPath(comp.endsWith(".html") ? comp : null);
      const loading = { path: comp, content: null };
      setEditingFile(loading);
      studioApiFetch(buildProjectApiPath(projectId, `/files/${encodeURIComponent(comp)}`))
        .then(async (r) => {
          if (!r.ok) throw new Error(`Failed to load ${comp} (${r.status})`);
          return r.json();
        })
        .then((data: { content?: string }) => {
          if (!isCurrent()) return;
          if (typeof data.content !== "string") throw new Error(`No content returned for ${comp}`);
          // A save may already have replaced this exact loading placeholder.
          const loaded = { path: comp, content: data.content };
          setEditingFile((current) => (current === loading ? loaded : current));
        })
        .catch((err) => {
          if (!isCurrent()) return;
          showToast(err instanceof Error ? err.message : `Failed to load ${comp}`, "error");
        });
    },
    [projectId, setEditingFile, setActiveCompPath, showToast],
  );
}
