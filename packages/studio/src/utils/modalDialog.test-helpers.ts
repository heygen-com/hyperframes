const TAUGHT = Symbol.for("hyperframes.studio.modalStandIn");

interface DomClasses {
  HTMLDialogElement: { prototype: HTMLDialogElement };
  Element: { prototype: Element };
}

/** happy-dom answers `:modal` false for every dialog; this answers as a browser does for one shown with showModal(). */
export function teachModalPseudoClass({ HTMLDialogElement, Element }: DomClasses): void {
  const dialogs = HTMLDialogElement.prototype as HTMLDialogElement & { [TAUGHT]?: true };
  if (dialogs[TAUGHT]) return;
  dialogs[TAUGHT] = true;
  const shown = new WeakSet<Element>();
  const { showModal, show, close } = dialogs;
  dialogs.showModal = function (this: HTMLDialogElement) {
    showModal.call(this);
    shown.add(this);
  };
  dialogs.show = function (this: HTMLDialogElement) {
    shown.delete(this);
    show.call(this);
  };
  dialogs.close = function (this: HTMLDialogElement, returnValue?: string) {
    shown.delete(this);
    close.call(this, returnValue);
  };
  const { matches } = Element.prototype;
  Element.prototype.matches = function (this: Element, selector: string) {
    if (selector !== ":modal") return matches.call(this, selector);
    return shown.has(this) && this.hasAttribute("open");
  } as Element["matches"];
}
