const MODAL_DIALOG_SELECTOR = "dialog[open], [role=dialog][aria-modal=true]";

const drawnAboveFullscreen = (dialog: Element) => dialog.localName === "dialog";

const shownModal = (dialog: Element) => {
  if (dialog.localName !== "dialog") return true;
  try {
    return dialog.matches(":modal");
  } catch {
    return true;
  }
};

// An open dialog owns the keyboard wherever focus sits, but only while it can be seen and used.
export function isModalDialogOpen(): boolean {
  const doc = globalThis.document;
  if (!doc) return false;
  const fullscreen = doc.fullscreenElement;
  return Array.from(doc.querySelectorAll(MODAL_DIALOG_SELECTOR)).some(
    (dialog) =>
      shownModal(dialog) &&
      (!fullscreen || drawnAboveFullscreen(dialog) || fullscreen.contains(dialog)) &&
      !dialog.closest("[inert]") &&
      (typeof dialog.checkVisibility !== "function" ||
        dialog.checkVisibility({ visibilityProperty: true })),
  );
}
