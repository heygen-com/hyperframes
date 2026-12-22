export const EXPORT_HELD_BY_EDIT =
  "The export didn't start because an edit couldn't be saved. Try the edit again, then export.";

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
