import type { StudioShellValue } from "../../contexts/StudioContext";
import { usePreviewVariablesStore } from "../../hooks/previewVariablesStore";
import type { StartRenderOptions } from "./useRenderQueue";

export const EXPORT_HELD_BY_EDIT = "Export didn't start: an edit couldn't be saved.";

/** Starts an export once every edit is saved; says so when one could not be. */
export async function exportOnceSaved(
  editsSaved: () => Promise<void>,
  showToast: (message: string, tone: "error") => void,
  start: () => Promise<unknown>,
): Promise<void> {
  try {
    await editsSaved();
  } catch {
    showToast(EXPORT_HELD_BY_EDIT, "error");
    return;
  }
  await start();
}

export function exportPreviewOnceSaved(
  { activeCompPath, waitForPendingDomEditSaves, showToast, renderQueue }: StudioShellValue,
  settings: Omit<StartRenderOptions, "composition" | "variables"> = {},
): Promise<void> {
  const variables = usePreviewVariablesStore.getState().values ?? undefined;
  return exportOnceSaved(waitForPendingDomEditSaves, showToast, () =>
    renderQueue.startRender({ ...settings, composition: activeCompPath, variables }),
  );
}
