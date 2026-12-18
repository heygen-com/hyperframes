import type { DomEditSelection } from "../components/editor/domEditing";
import {
  canEditElementTextInline,
  canEditSealedTextInline,
} from "../components/editor/domEditInlineText";
import { describePreviewElements } from "../player/lib/previewElements";
import type { UseDomSelectionReturn } from "./useDomSelectionTypes";

type BuildSelection = UseDomSelectionReturn["buildDomSelectionFromTarget"];

const NOT_FOUND = "this text was not found in the composition's source";
export const GONE = "the text's element is gone from the preview";
// The same gate that let the edit open, not the design panel's field rule: an element
// whose text holds a line break has no fields, and editing in place rewrites its markup.
const NOT_EDITABLE = "this text can't be edited in place";

async function readSealedSelection(
  sealed: { iframe: HTMLIFrameElement; handle: string },
  build: BuildSelection,
): Promise<DomEditSelection | null | string> {
  const [described] = (await describePreviewElements(sealed.iframe, [sealed.handle])) ?? [];
  return described ? build(described, { exactTarget: true, skipSourceProbe: true }) : GONE;
}

// The saved markup decides blankness: a kept selection still holds the text from before the edit.
const blankMarkup = (html: string) => {
  const template = document.createElement("template");
  template.innerHTML = html;
  return !template.content.textContent?.trim();
};

/** The stand-in's own selection: the one its edit opened on, else read from the frame. */
export async function sealedInlineTextSelection(
  element: HTMLElement,
  sealed: { iframe: HTMLIFrameElement; handle: string },
  build: BuildSelection,
  edit: { html: string; openedOn: DomEditSelection | undefined },
): Promise<DomEditSelection | string> {
  if (blankMarkup(edit.html)) return NOT_EDITABLE;
  const { openedOn } = edit;
  const selection =
    openedOn?.element === element ? openedOn : await readSealedSelection(sealed, build);
  if (typeof selection === "string") return selection;
  if (selection?.element !== element) return NOT_FOUND;
  return canEditSealedTextInline(selection) ? selection : NOT_EDITABLE;
}

function canCommitInlineTextSelection(selection: DomEditSelection, element: HTMLElement): boolean {
  if (selection.isCompositionHost || selection.isInsideLockedComposition) return false;
  return canEditElementTextInline(element);
}

/** The edited node, not the current selection: a press can open an edit on a child of what is selected. */
export async function liveInlineTextSelection(
  element: HTMLElement,
  doc: Document | null | undefined,
  build: BuildSelection,
): Promise<DomEditSelection | string> {
  if (!doc || !element.isConnected || element.ownerDocument !== doc) return GONE;
  const selection = await build(element, { exactTarget: true, skipSourceProbe: true });
  if (selection?.element !== element) return NOT_FOUND;
  return canCommitInlineTextSelection(selection, element) ? selection : NOT_EDITABLE;
}
