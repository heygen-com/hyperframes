import { Element as DomElement, HTMLDialogElement } from "happy-dom";
import { allowPortStandInsForTests } from "../../core/src/runtime/runtimePort";

if (typeof globalThis.CSS === "undefined") {
  (globalThis as Record<string, unknown>).CSS = {};
}
if (typeof CSS.escape !== "function") {
  CSS.escape = (value: string) => value.replace(/([^\w-])/g, "\\$1");
}

// happy-dom does not implement `window.confirm`. Vitest 3 let `vi.spyOn` invent
// a missing property; Vitest 4 refuses with "can only spy on a function", so the
// environment has to supply a real one for the guard tests to replace. Declining
// is the safe default: no test calls it without stubbing a return value first.
if (typeof globalThis.confirm !== "function") {
  (globalThis as Record<string, unknown>).confirm = () => false;
}

(globalThis as Record<string, unknown>).BASE_UI_ANIMATIONS_DISABLED = true;

allowPortStandInsForTests();

// happy-dom answers `:modal` false for every dialog; a browser answers true for one shown with showModal().
const shownModal = new WeakSet<object>();
const { showModal } = HTMLDialogElement.prototype;
HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
  showModal.call(this);
  shownModal.add(this);
};
const { matches } = DomElement.prototype;
DomElement.prototype.matches = function (this: DomElement, selector: string) {
  if (selector !== ":modal") return matches.call(this, selector);
  return shownModal.has(this) && this.hasAttribute("open");
};
