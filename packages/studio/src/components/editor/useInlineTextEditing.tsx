import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { InlineTextCaret } from "./InlineTextCaret";
import { InlineTextToolbar } from "./InlineTextToolbar";
import { useDomEditActionsContextOptional } from "../../contexts/DomEditContext";
import { useInlineTextEdit } from "../../hooks/useInlineTextEdit";
import { usePlayerStore } from "../../player/store/playerStore";
import { getPreviewTargetFromPointer } from "../../utils/studioPreviewHelpers";
import { previewFrameOpaque } from "../../player/lib/previewChannel";
import { isModalDialogOpen } from "../../utils/modalDialog";
import {
  canEditElementTextInline,
  canEditSealedTextInline,
  canOpenTextInline,
  isDoublePress,
  type PressMark,
} from "./domEditInlineText";
import type { DomEditSelection } from "./domEditingTypes";

type KeyChord = Pick<KeyboardEvent, "key" | "shiftKey" | "ctrlKey" | "metaKey" | "altKey">;
type Press = {
  clientX: number;
  clientY: number;
  currentTarget?: EventTarget | null;
  nativeEvent?: Event;
};

const pressedOnSelectionBox = (event: Press) =>
  event.currentTarget instanceof Element &&
  event.currentTarget.matches('[data-dom-edit-selection-box="true"]');

const isPlainEnter = (event: KeyChord) =>
  event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;

/**
 * The canvas' side of editing text where it sits.
 *
 * Holds the session, decides which presses open one, and knows the two things
 * the canvas has to do differently while one is open: stand aside so the caret
 * underneath can be reached, and stop taking focus back.
 *
 * The actions context is read here rather than threaded through the overlay's
 * props, the same way the agent surfaces in that overlay read it, and it is
 * absent in standalone player mounts, which have no project to edit.
 */
export function useInlineTextEditing(
  selectionRef: RefObject<DomEditSelection | null>,
  { hostInput = false }: { hostInput?: boolean } = {},
): {
  editing: boolean;
  /** Open an edit when this press pairs with the last one. */
  startFromPress: (event: Press) => boolean;
  /** Handle a key on the canvas. Returns true when it opened an edit. */
  handleKeyDown: (event: KeyChord) => boolean;
  /**
   * The styling controls for the current selection, for the caller to render.
   *
   * Handed back rather than mounted somewhere central because it belongs to the
   * session this hook owns, and appears and disappears with it.
   */
  toolbar: ReactNode;
} {
  const actions = useDomEditActionsContextOptional();
  const inlineText = useInlineTextEdit({
    onCommit: (commit) => actions?.handleDomRichTextCommit(commit),
    onLost: (reason) => actions?.handleDomTextEditLost(reason),
    onPause: () => usePlayerStore.getState().requestPlayback(false),
  });
  const lastPressRef = useRef<PressMark | null>(null);
  /** The press the host-mode record already took, and the one before it: the box never pairs a press with itself. */
  const recordedRef = useRef<{ event: Event; before: PressMark | null } | null>(null);

  /**
   * The element under this press, hit-tested now rather than read from state.
   *
   * Every cached answer in the overlay is React state that has not caught up
   * with the press happening now: the hover is documented as an async cache,
   * and the selection from the first press has not re-rendered. Reading either
   * meant the first double press on any element opened nothing, which is every
   * double press that matters.
   */
  const elementUnderPress = (event: Press) => {
    const iframe = actions?.previewIframeRef?.current;
    if (!iframe) return null;
    // A sealed frame cannot be hit-tested from here: only a press on the selection's box is known to be on it.
    if (previewFrameOpaque(iframe))
      return pressedOnSelectionBox(event) ? (selectionRef.current?.element ?? null) : null;
    // The same hit test the canvas uses to decide what was clicked; a plain
    // elementFromPoint only finds wrappers, since Studio suppresses pointer events.
    return getPreviewTargetFromPointer(iframe, event.clientX, event.clientY);
  };

  /** A point on Studio's canvas, in the scaled composition's coordinates. */
  const compositionPoint = (event: Press) => {
    const iframe = actions?.previewIframeRef?.current;
    if (!iframe) return undefined;
    // A sealed frame's window cannot be read; its viewport is the frame element's own box.
    const width = previewFrameOpaque(iframe)
      ? iframe.clientWidth
      : iframe.contentWindow?.innerWidth;
    if (!width) return undefined;
    const box = iframe.getBoundingClientRect();
    const scale = box.width / width || 1;
    return { x: (event.clientX - box.left) / scale, y: (event.clientY - box.top) / scale };
  };

  const markOf = (event: Press): PressMark => ({
    x: event.clientX,
    y: event.clientY,
    at: Date.now(),
    element: elementUnderPress(event),
  });

  /** The element this press opens when it pairs with the last one, else null. */
  const pairedPress = (event: Press) => {
    const iframe = actions?.previewIframeRef?.current;
    const recorded = recordedRef.current;
    const previous =
      recorded && recorded.event === event.nativeEvent ? recorded.before : lastPressRef.current;
    const press = markOf(event);
    const sealed = Boolean(iframe && previewFrameOpaque(iframe));
    const paired = isDoublePress(previous, press, sealed);
    lastPressRef.current = press;
    return paired ? press.element : null;
  };
  const recordPress = (event: PointerEvent) => {
    recordedRef.current = { event, before: lastPressRef.current };
    lastPressRef.current = markOf(event);
  };
  const recordPressRef = useRef(recordPress);
  recordPressRef.current = recordPress;

  // A host that takes the canvas' presses takes the first press of a double press too:
  // record every press, before the host acts on it, so the second one has its pair.
  useEffect(() => {
    if (!hostInput) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.button === 0) recordPressRef.current(event);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [hostInput]);

  const openTextAt = (element: HTMLElement, event: Press) => {
    const selection = selectionRef.current;
    if (selection?.handle && selection.element === element)
      return (
        canEditSealedTextInline(selection) &&
        inlineText.start(element, compositionPoint(event), selection)
      );
    if (!canEditElementTextInline(element)) return false;
    // The caret opens where the press landed, which means mapping the point
    // out of Studio's coordinates and into the composition's own.
    return inlineText.start(element, compositionPoint(event));
  };

  // Enter opens the selected element's text, the way every design tool does,
  // and is the dependable way in: a double press has to survive the canvas'
  // gesture machinery, while this is one key on a selection that has settled.
  const handleKeyDown = (event: KeyChord) => {
    if (!isPlainEnter(event) || inlineText.session) return false;
    const target = selectionRef.current;
    return Boolean(
      target && canOpenTextInline(target) && inlineText.start(target.element, undefined, target),
    );
  };
  const handleKeyDownRef = useRef(handleKeyDown);
  handleKeyDownRef.current = handleKeyDown;
  // A host-mode canvas takes no presses of its own, so it is rarely focused;
  // with nothing focused, Enter comes via the window.
  useEffect(() => {
    if (!hostInput) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const { body, documentElement } = window.document;
      if (event.defaultPrevented || (event.target !== body && event.target !== documentElement))
        return;
      if (isModalDialogOpen()) return;
      if (handleKeyDownRef.current(event)) event.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hostInput]);

  return {
    editing: inlineText.session !== null,
    toolbar: (
      <>
        <InlineTextToolbar
          session={inlineText.session}
          iframe={actions?.previewIframeRef?.current ?? null}
        />
        <InlineTextCaret
          session={inlineText.session}
          iframe={actions?.previewIframeRef?.current ?? null}
        />
      </>
    ),
    handleKeyDown,
    startFromPress: (event) => {
      if (inlineText.session) return false;
      const element = pairedPress(event);
      return element !== null && openTextAt(element, event);
    },
  };
}
