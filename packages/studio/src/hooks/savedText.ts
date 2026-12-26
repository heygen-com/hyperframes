import type { DomEditSelection } from "../components/editor/domEditing";
import { getSourceFileForElement } from "../components/editor/domEditingDom";
import {
  authoredElementAsSaved,
  parseSavedSource,
  savedMarkupElseLive,
} from "../utils/authoredSource";
import type { reportDomEditPersistFailure } from "./domEditPersistFailure";
import { textSavesSettled } from "./textSaves";

const SILENT = "script, style, template, noscript";

export function sameTextAsWritten(
  file: string,
  selection: DomEditSelection,
  drawn: string,
): string {
  const shown = inert(`<div>${drawn}</div>`);
  if (selection.hfId) shown.setAttribute("data-hf-id", selection.hfId);
  if (selection.id) shown.id = selection.id;
  const saved = savedMarkupElseLive(parseSavedSource(file), shown, selection.sourceFile);
  if (!saved.readFrom) return drawn;
  const written = inert(saved.html);
  if (!shown.querySelector(SILENT))
    for (const silent of written.querySelectorAll(SILENT)) silent.remove();
  return written.textContent === shown.textContent ? written.innerHTML : drawn;
}

function inert(markup: string): Element {
  const page = document.createElement("template");
  page.innerHTML = markup;
  return page.content.firstElementChild!;
}

export const TEXT_CHANGED_OUTSIDE =
  "This text was also changed outside Studio. Your version was kept. Undo brings the other one back.";

type ShowToast = Parameters<typeof reportDomEditPersistFailure>[3];

/** A refused text save says the typed words too, so they can be copied out of the message. */
export function sayingTypedWords(showToast: ShowToast, html: string): ShowToast {
  const words = inert(`<div>${html}</div>`).textContent?.trim();
  return (message, ...rest) =>
    showToast(words ? `${message}. You typed: ${words}` : message, ...rest);
}

type FileReader = { read: (path: string) => Promise<string>; activeCompPath: string | null };

let files: FileReader | null = null;
const fileAtOpen = new WeakMap<HTMLElement, Promise<string | null>>();

/** Where an opening edit reads its file; the returned function takes the reader away again. */
export function setTextEditFiles(reader: FileReader): () => void {
  files = reader;
  return () => void (files === reader && (files = null));
}

export function rememberFileAtOpen(element: HTMLElement, openedOn?: DomEditSelection): void {
  if (!files) return;
  const { read, activeCompPath } = files;
  const path = openedOn?.sourceFile ?? getSourceFileForElement(element, activeCompPath).sourceFile;
  const reading = Promise.resolve(textSavesSettled(element)).then(() => read(path));
  fileAtOpen.set(
    element,
    reading.catch(() => null),
  );
}

function markupIn(file: string, selection: DomEditSelection): string | null {
  const element = authoredElementAsSaved(parseSavedSource(file), selection);
  return element && element.innerHTML.replace(/ data-hf-id="[^"]*"/g, "");
}

/** Compares the element's text in the file as its edit opened with the file its save replaced. */
export function outsideTextChange(element: HTMLElement) {
  const opened = fileAtOpen.get(element);
  let replaced: string | null = null;
  return {
    onReplaced: (file: string) => void (replaced = file),
    found: async (selection: DomEditSelection): Promise<boolean> => {
      const before = await opened;
      if (before == null || replaced === null || before === replaced) return false;
      return markupIn(before, selection) !== markupIn(replaced, selection);
    },
  };
}
