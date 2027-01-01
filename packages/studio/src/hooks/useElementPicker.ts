import { useState, useCallback, useEffect, useRef } from "react";
import { scanHtmlOpeningTags } from "@hyperframes/parsers";
import { useMountEffect } from "./useMountEffect";
import {
  applyPatchByTarget,
  hasUniqueSourceId,
  readTagSnippetByTarget,
  type PatchOperation,
} from "../utils/sourcePatcher";
import {
  acceptStudioRuntimeMessage,
  postRuntimeControlMessage,
} from "../player/lib/runtimeProtocol";
import { frameOrigins } from "../player/lib/bridgePlayback";
import { previewComputedStyles, previewFrameOpaque } from "../player/lib/previewChannel";
import { escapeHtmlText } from "../components/editor/domEditingLayers";
import {
  previewedPath,
  writePicked,
  type PickedSource,
  type PendingWrite,
  recordPendingWrite,
  settlePendingWrites,
  withPendingWrites,
  type PickedWrite,
} from "./elementPickerWrites";
import { PICKED_STYLE_PROPERTIES, readComputedStyles } from "./elementPickerStyles";
import {
  createElementPickerHoverLabel,
  type ElementPickerHoverInfo,
  type ElementPickerHoverLabel,
} from "./elementPickerHoverLabel";

const pickedSource = Symbol("pickedSource");
type PickedFile = { html: string | undefined };

export interface PickedElement {
  id: string | null;
  tagName: string;
  selector: string;
  sourceFile?: string | null;
  sourceIndex?: number;
  [pickedSource]?: { path: string; preview: string; file: PickedFile };
  label: string;
  boundingBox: { x: number; y: number; width: number; height: number };
  textContent: string | null;
  src: string | null;
  dataAttributes: Record<string, string>;
  computedStyles: Record<string, string>;
}

interface UseElementPickerReturn {
  isPickMode: boolean;
  pickedElement: PickedElement | null;
  enablePick: () => void;
  disablePick: () => void;
  clearPick: () => void;
  /** Update a CSS property on the picked element live + persist to source */
  setStyle: (prop: string, value: string) => void;
  /** Update a data attribute on the picked element + persist to source */
  setDataAttr: (attr: string, value: string) => void;
  /** Update the text content of the picked element + persist to source */
  setTextContent: (text: string) => void;
  /** Override the active iframe (for zoomed canvas view). Pass null to restore primary. */
  setActiveIframe: (el: HTMLIFrameElement | null) => void;
  /** Ref that always points to the active iframe (focused canvas frame or preview panel) */
  activeIframeRef: React.RefObject<HTMLIFrameElement | null>;
}

interface PickerOptions {
  /** Workspace files for source patching */
  workspaceFiles?: Record<string, string>;
  /** Callback to sync patched files to the project */
  onSyncFiles?: (files: Record<string, string>) => void;
}

interface UseElementPickerSessionReturn extends Omit<
  UseElementPickerReturn,
  "setStyle" | "setDataAttr" | "setTextContent"
> {
  setPickedElement: React.Dispatch<React.SetStateAction<PickedElement | null>>;
  getActiveIframe: () => HTMLIFrameElement | null;
}

function usePickerHoverLabel(): {
  clearHover: () => void;
  disposeHover: () => void;
  showHover: (info: ElementPickerHoverInfo, iframe: HTMLIFrameElement) => void;
} {
  const hoverLabelRef = useRef<ElementPickerHoverLabel | null>(null);
  const clearHover = useCallback(() => hoverLabelRef.current?.clear(), []);
  const disposeHover = useCallback(() => hoverLabelRef.current?.dispose(), []);
  const showHover = useCallback((info: ElementPickerHoverInfo, iframe: HTMLIFrameElement) => {
    hoverLabelRef.current ??= createElementPickerHoverLabel();
    hoverLabelRef.current.show(info, iframe);
  }, []);
  return { clearHover, disposeHover, showHover };
}

function useActivePickerIframe(
  iframeRef: React.RefObject<HTMLIFrameElement | null>,
  isPickModeRef: React.RefObject<boolean>,
  clearHover: () => void,
): {
  activeIframeRef: React.RefObject<HTMLIFrameElement | null>;
  getActiveIframe: () => HTMLIFrameElement | null;
  setActiveIframe: (el: HTMLIFrameElement | null) => void;
} {
  const activeOverrideRef = useRef<HTMLIFrameElement | null>(null);
  const activeIframeRef = useRef<HTMLIFrameElement | null>(null);
  const lastRenderedActiveIframeRef = useRef<HTMLIFrameElement | null>(null);
  const getActiveIframe = useCallback(
    () => activeOverrideRef.current ?? iframeRef.current,
    [iframeRef],
  );
  const setActiveIframe = useCallback(
    (el: HTMLIFrameElement | null) => {
      const previous = activeOverrideRef.current ?? iframeRef.current;
      const next = el ?? iframeRef.current;
      if (previous === next) return;
      clearHover();
      if (isPickModeRef.current) postPickerControl(previous, "disable-pick-mode");
      activeOverrideRef.current = el;
      activeIframeRef.current = next;
      lastRenderedActiveIframeRef.current = next;
      if (isPickModeRef.current) postPickerControl(next, "enable-pick-mode");
    },
    [clearHover, iframeRef, isPickModeRef],
  );
  const renderedActiveIframe = getActiveIframe();
  useEffect(() => {
    const previous = lastRenderedActiveIframeRef.current;
    if (previous !== renderedActiveIframe) {
      clearHover();
      if (isPickModeRef.current) {
        postPickerControl(previous, "disable-pick-mode");
        postPickerControl(renderedActiveIframe, "enable-pick-mode");
      }
    }
    lastRenderedActiveIframeRef.current = renderedActiveIframe;
  }, [clearHover, isPickModeRef, renderedActiveIframe]);
  activeIframeRef.current = getActiveIframe();
  return { activeIframeRef, getActiveIframe, setActiveIframe };
}

function useElementPickerSession(
  iframeRef: React.RefObject<HTMLIFrameElement | null>,
  captureSource: (picked: PickedElement, iframe: HTMLIFrameElement) => void,
): UseElementPickerSessionReturn {
  const [isPickMode, setIsPickMode] = useState(false);
  const [pickedElement, setPickedElement] = useState<PickedElement | null>(null);
  const isPickModeRef = useRef(false);
  const pickedElementRef = useRef<PickedElement | null>(null);
  pickedElementRef.current = pickedElement;
  const pickStartSelectionRef = useRef<PickedElement | null | undefined>(undefined);
  const { clearHover, disposeHover, showHover } = usePickerHoverLabel();
  const { activeIframeRef, getActiveIframe, setActiveIframe } = useActivePickerIframe(
    iframeRef,
    isPickModeRef,
    clearHover,
  );

  const enablePick = useCallback(() => {
    if (isPickModeRef.current || !postPickerControl(getActiveIframe(), "enable-pick-mode")) return;
    pickStartSelectionRef.current = pickedElementRef.current;
    isPickModeRef.current = true;
    setIsPickMode(true);
  }, [getActiveIframe]);

  const cancelPick = useCallback(
    (notifyRuntime: boolean) => {
      if (notifyRuntime) {
        postPickerControl(getActiveIframe(), "disable-pick-mode");
      }
      const selection = pickStartSelectionRef.current;
      pickStartSelectionRef.current = undefined;
      if (selection !== undefined) {
        pickedElementRef.current = selection;
        setPickedElement(selection);
      }
      isPickModeRef.current = false;
      clearHover();
      setIsPickMode(false);
    },
    [clearHover, getActiveIframe],
  );

  const disablePick = useCallback(() => cancelPick(true), [cancelPick]);

  const clearPick = useCallback(() => {
    pickedElementRef.current = null;
    setPickedElement(null);
  }, []);

  const originsOfWindowsThatWerePrimary = useRef(new WeakMap<MessageEventSource, string[]>());

  const showPicked = (el: PickedElementInfo, iframe: HTMLIFrameElement) => {
    const next = toPickedElement(el, iframe);
    captureSource(next, iframe);
    pickedElementRef.current = next;
    setPickedElement(next);
    if (!previewFrameOpaque(iframe)) return;
    void previewComputedStyles(iframe, next.selector, PICKED_STYLE_PROPERTIES).then((styles) => {
      if (!styles || pickedElementRef.current !== next) return;
      const filled = { ...next, computedStyles: styles };
      pickedElementRef.current = filled;
      setPickedElement(filled);
    });
  };

  useEffect(() => {
    if (!isPickMode) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        elementOwnsEscape(event.target)
      )
        return;
      event.preventDefault();
      disablePick();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [disablePick, isPickMode]);

  // Listen for picker messages from the iframe
  useMountEffect(() => {
    // One guard per message field, then one branch per message type.
    // fallow-ignore-next-line complexity
    const handleMessage = (e: MessageEvent) => {
      const data = e.data;
      if (data?.source !== "hf-preview") return;
      if (!acceptStudioRuntimeMessage(data)) return;
      // The primary frame, the active override, or a primary frame a reload just swapped out.
      const activeIframe = getActiveIframe();
      if (!activeIframe) return;
      if (!e.source) return;
      const primary = iframeRef.current;
      if (primary && e.source === primary.contentWindow)
        originsOfWindowsThatWerePrimary.current.set(e.source, frameOrigins(primary));
      const origins =
        e.source === activeIframe.contentWindow
          ? frameOrigins(activeIframe)
          : originsOfWindowsThatWerePrimary.current.get(e.source);
      if (!origins?.includes(e.origin)) return;

      if (data.type === "element-hovered") {
        if (e.source !== activeIframe.contentWindow || !isPickModeRef.current) return;
        const info = toHoverInfo(data.elementInfo);
        if (info) showHover(info, activeIframe);
        return;
      }

      if (data.type === "element-picked" && data.elementInfo) {
        showPicked(data.elementInfo, activeIframe);
        pickStartSelectionRef.current = undefined;
        isPickModeRef.current = false;
        clearHover();
        setIsPickMode(false);
      } else if (data.type === "element-pick-candidates") {
        // Multiple candidates at click point — pick the first one
        const el = data.candidates?.[data.selectedIndex ?? 0];
        if (el) showPicked(el, activeIframe);
      }

      if (data.type === "pick-mode-cancelled") {
        cancelPick(false);
      }
    };

    window.addEventListener("message", handleMessage);
    return () => {
      window.removeEventListener("message", handleMessage);
      if (isPickModeRef.current) {
        postPickerControl(getActiveIframe(), "disable-pick-mode");
      }
      disposeHover();
    };
  });

  return {
    isPickMode,
    pickedElement,
    setPickedElement,
    getActiveIframe,
    enablePick,
    disablePick,
    clearPick,
    setActiveIframe,
    activeIframeRef,
  };
}

/** Element picking through the HyperFrame runtime's postMessage API. */
export function useElementPicker(
  iframeRef: React.RefObject<HTMLIFrameElement | null>,
  options?: PickerOptions,
): UseElementPickerReturn {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const pendingWritesRef = useRef(new Map<string, PendingWrite>());
  const pickedFiles = useRef(new Map<string, PickedFile>());
  settlePendingWrites(pendingWritesRef.current, options?.workspaceFiles);

  const currentSource = useCallback(
    (path: string) =>
      pendingWritesRef.current.get(path)?.writes.at(-1) ??
      optionsRef.current?.workspaceFiles?.[path],
    [],
  );
  const captureSource = (picked: PickedElement, iframe: HTMLIFrameElement) => {
    const files = optionsRef.current?.workspaceFiles;
    if (
      !files ||
      (picked.sourceIndex === undefined && !picked.id && !picked.dataAttributes["data-hf-id"])
    )
      return;
    const preview = previewedPath(iframe);
    const path = workspacePath(files, picked.sourceFile || preview);
    // Picks of the same file version share edits, even if a sealed preview replies after the next pick.
    const html = currentSource(path);
    const known = pickedFiles.current.get(path);
    const file = known && known.html === html ? known : { html };
    pickedFiles.current.set(path, file);
    picked[pickedSource] = { path, preview, file };
  };

  const {
    isPickMode,
    pickedElement,
    setPickedElement,
    getActiveIframe,
    enablePick,
    disablePick,
    clearPick,
    setActiveIframe,
    activeIframeRef,
  } = useElementPickerSession(iframeRef, captureSource);

  const syncToSource = useCallback(
    (picked: PickedElement, source: PickedSource, op: PatchOperation) => {
      const opts = optionsRef.current;
      if (!opts?.workspaceFiles || !opts.onSyncFiles) return;
      const pending = pendingWritesRef.current;
      const files = withPendingWrites(opts.workspaceFiles, pending);
      const patch = patchPicked(files, picked, source, op);
      if (!patch || patch.after === patch.before) return;
      recordPendingWrite(pending, patch.path, opts.workspaceFiles[patch.path], patch.after);
      advancePicks(pickedFiles.current, picked, patch, op);
      opts.onSyncFiles({ [patch.path]: patch.after });
    },
    [],
  );

  const writePickedElement = useCallback(
    (write: PickedWrite, shown: (prev: PickedElement) => PickedElement, op: PatchOperation) => {
      const activeIframe = getActiveIframe();
      const picked = pickedElement;
      if (!picked?.selector || !activeIframe) return;
      const snapshot = picked[pickedSource];
      const stale = () => {
        if (!snapshot) return false;
        if (previewedPath(activeIframe) !== snapshot.preview) return true;
        const html = currentSource(snapshot.path);
        if (html === snapshot.file.html) return false;
        return (
          picked.sourceIndex !== undefined ||
          !html ||
          !hasUniqueSourceId(html, picked.id, picked.dataAttributes["data-hf-id"])
        );
      };
      if (stale()) return;
      const saved = (source: PickedSource | null) => {
        if (!source || stale()) return;
        setPickedElement((prev) => (prev && samePick(prev, picked) ? shown(prev) : prev));
        syncToSource(picked, source, op);
      };
      const source = writePicked(activeIframe, picked.selector, write);
      if (source instanceof Promise) void source.then(saved);
      else saved(source);
    },
    [pickedElement, getActiveIframe, setPickedElement, syncToSource, currentSource],
  );

  const setStyle = useCallback(
    (prop: string, value: string) =>
      writePickedElement(
        { live: (el) => el.style.setProperty(prop, value), sealed: { styles: [[prop, value]] } },
        (prev) => ({ ...prev, computedStyles: { ...prev.computedStyles, [prop]: value } }),
        { type: "inline-style", property: prop, value },
      ),
    [writePickedElement],
  );

  const setDataAttr = useCallback(
    (attr: string, value: string) =>
      writePickedElement(
        {
          live: (el) => el.setAttribute(`data-${attr}`, value),
          sealed: { attributes: [[`data-${attr}`, value]] },
        },
        (prev) => ({ ...prev, dataAttributes: { ...prev.dataAttributes, [attr]: value } }),
        { type: "attribute", property: attr, value },
      ),
    [writePickedElement],
  );

  const setTextContent = useCallback(
    (text: string) =>
      writePickedElement(
        {
          live: (el) => {
            el.textContent = text;
          },
          sealed: { html: escapeHtmlText(text) },
        },
        (prev) => ({ ...prev, textContent: text }),
        { type: "text-content", property: "textContent", value: escapeHtmlText(text) },
      ),
    [writePickedElement],
  );

  return {
    isPickMode,
    pickedElement,
    enablePick,
    disablePick,
    clearPick,
    setStyle,
    setDataAttr,
    setTextContent,
    setActiveIframe,
    /** Ref that always points to the active iframe (focused canvas frame or preview panel) */
    activeIframeRef,
  };
}

const samePick = (a: PickedElement, b: PickedElement) => a.selector === b.selector && a.id === b.id;

function elementOwnsEscape(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'dialog,[role="dialog"],[aria-modal="true"],input,textarea,select,[contenteditable="true"],[contenteditable=""],[data-studio-escape-owner]',
    ),
  );
}

function postPickerControl(
  iframe: HTMLIFrameElement | null | undefined,
  action: "enable-pick-mode" | "disable-pick-mode",
): boolean {
  try {
    postRuntimeControlMessage(iframe?.contentWindow, action);
    return true;
  } catch {
    return false;
  }
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isOptionalString(value: unknown): value is string | null | undefined {
  return value === null || value === undefined || typeof value === "string";
}

function toHoverInfo(value: unknown): ElementPickerHoverInfo | null {
  if (!isUnknownRecord(value)) return null;
  const info = value;
  const box = info.boundingBox;
  if (typeof info.tagName !== "string" || !isUnknownRecord(box)) return null;
  const coordinates = [box.x, box.y, box.width, box.height];
  if (!coordinates.every(isFiniteNumber)) return null;
  const [x, y, width, height] = coordinates as [number, number, number, number];
  if (!isOptionalString(info.id) || !isOptionalString(info.className)) return null;
  return {
    id: typeof info.id === "string" ? info.id : null,
    className: typeof info.className === "string" ? info.className : null,
    tagName: info.tagName,
    boundingBox: { x, y, width, height },
  };
}

type PickedElementInfo = Partial<Omit<PickedElement, "computedStyles">>;

// A default per field of the runtime's element info.
// fallow-ignore-next-line complexity
function toPickedElement(el: PickedElementInfo, iframe: HTMLIFrameElement): PickedElement {
  return {
    id: el.id ?? null,
    tagName: el.tagName ?? "div",
    selector: el.selector ?? "",
    sourceFile:
      el.sourceFile ??
      (el.dataAttributes?.["data-composition-file"] ? previewedPath(iframe) : undefined),
    sourceIndex: el.sourceIndex,
    label: el.label ?? el.tagName ?? "Element",
    boundingBox: el.boundingBox ?? { x: 0, y: 0, width: 0, height: 0 },
    textContent: el.textContent ?? null,
    src: el.src ?? null,
    dataAttributes: el.dataAttributes ?? {},
    computedStyles: readComputedStyles(iframe, el.selector ?? ""),
  };
}

function workspacePath(files: Record<string, string>, path: string): string {
  return files[path] !== undefined ? path : path.replace(/^\.\//, "");
}

interface SourcePatch {
  path: string;
  before: string;
  after: string;
}

function advancePicks(
  files: Map<string, PickedFile>,
  picked: PickedElement,
  { path, before, after }: SourcePatch,
  op: PatchOperation,
) {
  const file = files.get(path);
  if (file?.html !== before) return;
  if (op.type === "attribute" && op.property.toLowerCase() === "hf-id") {
    files.delete(path);
    return;
  }
  // Replacing a parent's contents can remove an earlier copy and shift the next pick's index.
  if (
    op.type !== "text-content" ||
    scanHtmlOpeningTags(before).length === scanHtmlOpeningTags(after).length
  ) {
    file.html = after;
    return;
  }
  const next = { html: after };
  files.set(path, next);
  const snapshot = picked[pickedSource];
  if (snapshot?.path === path) snapshot.file = next;
}

function pickedTarget(picked: PickedElement, source: PickedSource) {
  // Sealed element descriptions shorten long attributes. The pick has the full value.
  const hfId = picked.dataAttributes["data-hf-id"] ?? source.hfId;
  if (!picked.id && !hfId) return null;
  return {
    ...(picked.id ? { id: picked.id } : { hfId: hfId! }),
    attributeIndex: picked.sourceIndex,
    trackIndex: picked.dataAttributes["data-track-index"],
  };
}

function patchPicked(
  files: Record<string, string>,
  picked: PickedElement,
  source: PickedSource,
  op: PatchOperation,
): SourcePatch | null {
  const target = pickedTarget(picked, source);
  if (!target) return null;
  const matches = (path: string) => readTagSnippetByTarget(files[path] ?? "", target) !== undefined;
  let path = workspacePath(files, picked.sourceFile || source.ownFile);
  if (!matches(path)) {
    if (picked.sourceIndex !== undefined || picked[pickedSource]?.path === path) return null;
    const candidates = Object.keys(files).filter(matches);
    if (candidates.length !== 1) return null;
    path = candidates[0]!;
  }
  const before = files[path]!;
  return { path, before, after: applyPatchByTarget(before, target, op) };
}
