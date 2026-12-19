const MODAL_DIALOG_SELECTOR = "dialog[open], [role=dialog][aria-modal=true]";

// An open dialog owns the keyboard wherever focus sits, but only while it can be seen and used.
// A native dialog from showModal() draws above a fullscreen element; an aria-modal one must sit inside it.
export function isModalDialogOpen(): boolean {
  const doc = globalThis.document;
  if (!doc) return false;
  const fullscreen = doc.fullscreenElement;
  return Array.from(doc.querySelectorAll(MODAL_DIALOG_SELECTOR)).some(
    (dialog) =>
      (!fullscreen || dialog.localName === "dialog" || fullscreen.contains(dialog)) &&
      !dialog.closest("[inert]") &&
      (typeof dialog.checkVisibility !== "function" ||
        dialog.checkVisibility({ visibilityProperty: true })),
  );
}
