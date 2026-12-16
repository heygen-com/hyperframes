/**
 * Element handles for the editing channel. The parent never receives an element, only a handle this
 * module gives it and the plain data `describeElement` reads from it. Handles live for one page load:
 * the maps are module state, and an entry goes once its element is garbage-collected.
 */
import { isDragChromeHost } from "./editing/dragChrome";
import {
  buildStableSelector,
  MAX_DESCRIBE_HANDLES,
  MAX_ELEMENT_ENTRIES,
  MAX_ELEMENT_TEXT,
  MAX_ELEMENT_VALUE,
  MAX_POINT_STACK,
  MAX_QUERY_MATCHES,
  MAX_SOURCE_GROUPS,
  readElementSource,
  type EditingElementDescription,
  type EditingElementHandle,
  type EditingElementHit,
  type EditingElementMatch,
  type EditingElementSource,
} from "./editingElement";
import { buildElementLabel, NO_TEXT, renderedTextOf } from "./elementLabel";
import { layoutOf } from "./drawnBox";
import { isEditableText } from "./editing/textMarkup";

// Drawn on first use, not at load: a render seeds getRandomValues, and a draw here would shift the
// composition's own random values.
let load = "";
const loadId = () =>
  (load ||= Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join(""));
const numbers = new WeakMap<Element, number>();
const elements = new Map<number, WeakRef<Element>>();
const collected = new FinalizationRegistry<number>((n) => {
  if (!elements.get(n)?.deref()) elements.delete(n);
});
let lastNumber = 0;

export function handleFor(element: Element): EditingElementHandle {
  let n = numbers.get(element);
  if (n === undefined) {
    n = ++lastNumber;
    numbers.set(element, n);
    collected.register(element, n);
  }
  if (!elements.has(n)) elements.set(n, new WeakRef(element));
  return `${loadId()}:${n}`;
}

/** The live element in this document behind `handle`, else null. */
export function elementForHandle(handle: EditingElementHandle): Element | null {
  const [handleLoad, count] = handle.split(":");
  if (handleLoad !== loadId()) return null;
  const n = Number(count);
  const element = elements.get(n)?.deref();
  if (!element) elements.delete(n);
  // A parked scene's nodes come back, so a disconnected element keeps its entry.
  return element?.isConnected && element.ownerDocument === document ? element : null;
}

/** How many elements hold a live entry; for tests of the bound. */
export const trackedHandleCount = () => elements.size;

const sameSource = (a: EditingElementSource, b: EditingElementSource) =>
  a.file === b.file &&
  a.compositionId === b.compositionId &&
  a.originalCompositionId === b.originalCompositionId;

/** The element's source when every field fits the port; null otherwise, since a cut path or id names another file. */
function boundedSource(element: Element): EditingElementSource | null {
  const source = readElementSource(element);
  const fields = [source.file, source.compositionId, source.originalCompositionId];
  return fields.every((field) => field === null || field.length <= MAX_ELEMENT_VALUE)
    ? source
    : null;
}

function matchesBefore(element: Element, selector: string | undefined) {
  if (!selector?.startsWith(".")) return null;
  const groups: Array<{ source: EditingElementSource; count: number }> = [];
  let matches: NodeListOf<Element>;
  try {
    matches = document.querySelectorAll(selector);
  } catch {
    return null;
  }
  for (const match of matches) {
    if (match === element) return groups;
    const source = boundedSource(match);
    if (!source) return null;
    const group = groups.find((entry) => sameSource(entry.source, source));
    if (group) group.count += 1;
    else if (groups.push({ source, count: 1 }) > MAX_SOURCE_GROUPS) return null;
  }
  return null;
}

type Cut = { truncated: boolean };

/** A value over `limit` is cut: a `dataUrl` one starting `data:` to its header, any other by length. */
function cut(value: string, limit: number, state: Cut, dataUrl = false): string {
  if (value.length <= limit) return value;
  state.truncated = true;
  const header = dataUrl && value.startsWith("data:") ? value.slice(0, value.indexOf(",") + 1) : "";
  return (header || value).slice(0, limit);
}

function renderedText(element: Element, state: Cut): string {
  return cut(renderedTextOf(element, MAX_ELEMENT_TEXT), MAX_ELEMENT_TEXT, state);
}

function inlineStyles(element: Element, state: Cut): Record<string, string> {
  const styles: Record<string, string> = {};
  const declared = (element as Partial<ElementCSSInlineStyle>).style;
  if (!declared) return styles;
  if (declared.length > MAX_ELEMENT_ENTRIES) state.truncated = true;
  for (let index = 0; index < Math.min(declared.length, MAX_ELEMENT_ENTRIES); index += 1) {
    const name = declared.item(index);
    if (name.length > MAX_ELEMENT_VALUE) {
      state.truncated = true;
      continue;
    }
    styles[name] = cut(declared.getPropertyValue(name), MAX_ELEMENT_VALUE, state, true);
  }
  return styles;
}

function attributes(element: Element, state: Cut): EditingElementDescription["attributes"] {
  const named = Array.from(element.attributes).filter((attribute) => attribute.name !== "style");
  const kept = named.filter((attribute) => attribute.name.length <= MAX_ELEMENT_VALUE);
  if (kept.length < named.length || kept.length > MAX_ELEMENT_ENTRIES) state.truncated = true;
  return kept
    .slice(0, MAX_ELEMENT_ENTRIES)
    .map((attribute) => [attribute.name, cut(attribute.value, MAX_ELEMENT_VALUE, state, true)]);
}

function children(element: Element, state: Cut): EditingElementDescription["children"] {
  const out: EditingElementDescription["children"] = [];
  const textless = NO_TEXT.has(element.localName);
  for (const node of element.childNodes) {
    if (out.length >= MAX_ELEMENT_ENTRIES) {
      state.truncated = true;
      break;
    }
    if (node.nodeType === Node.ELEMENT_NODE) out.push({ handle: handleFor(node as Element) });
    else if (node.nodeType === Node.TEXT_NODE && !textless)
      out.push({ text: cut(node.nodeValue ?? "", MAX_ELEMENT_TEXT, state) });
  }
  return out;
}

export function elementHit(element: Element): EditingElementHit {
  const rect = element.getBoundingClientRect();
  return {
    handle: handleFor(element),
    tag: element.tagName.toLowerCase().slice(0, MAX_ELEMENT_VALUE),
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
  };
}

const whole = (value: string | undefined) =>
  value && value.length <= MAX_ELEMENT_VALUE ? value : undefined;

function describeElement(element: Element): EditingElementDescription | null {
  const source = boundedSource(element);
  if (!source) return null;
  const selector = whole(buildStableSelector(element));
  const state: Cut = { truncated: false };
  const text = renderedText(element, state);
  return {
    ...elementHit(element),
    label: buildElementLabel(element, text).slice(0, MAX_ELEMENT_VALUE),
    parent: element.parentElement ? handleFor(element.parentElement) : null,
    id: whole(element.id) ?? null,
    selector: selector ?? null,
    matchesBefore: matchesBefore(element, selector),
    source,
    locked: element.closest("[data-timeline-locked]") !== null,
    attributes: attributes(element, state),
    inlineStyles: inlineStyles(element, state),
    text,
    children: children(element, state),
    truncated: state.truncated,
    textMarkup: isEditableText(element),
    layout: layoutOf(element),
  };
}

export function elementsAtPoint(x: number, y: number): EditingElementHit[] {
  return document.elementsFromPoint(x, y).slice(0, MAX_POINT_STACK).map(elementHit);
}

export function describeHandles(
  requested: readonly EditingElementHandle[],
): Array<EditingElementDescription | null> {
  return requested.map((handle) => {
    const element = elementForHandle(handle);
    return element ? describeElement(element) : null;
  });
}

export function ancestorHandles(
  requested: readonly EditingElementHandle[],
): Array<EditingElementHandle[] | null> {
  return requested.map((handle) => {
    const element = elementForHandle(handle);
    if (!element) return null;
    const chain: EditingElementHandle[] = [];
    let node = element.parentElement;
    for (; node && chain.length < MAX_DESCRIBE_HANDLES; node = node.parentElement) {
      chain.push(handleFor(node));
    }
    return chain;
  });
}

export function readEveryMatch<T>(
  selector: string,
  read: (element: Element) => T,
): { matches: Array<T | null>; truncated: boolean } {
  const matches: Array<T | null> = [];
  for (const element of document.querySelectorAll(selector)) {
    if (isDragChromeHost(element)) continue;
    if (matches.length === MAX_QUERY_MATCHES) return { matches, truncated: true };
    matches.push(boundedSource(element) ? read(element) : null);
  }
  return { matches, truncated: false };
}

export function queryElements(selector: string): {
  matches: EditingElementMatch[];
  truncated: boolean;
} {
  const matches: EditingElementMatch[] = [];
  let truncated = false;
  for (const element of document.querySelectorAll(selector)) {
    if (isDragChromeHost(element)) continue;
    if (matches.length === MAX_QUERY_MATCHES) return { matches, truncated: true };
    const source = boundedSource(element);
    if (source) matches.push({ handle: handleFor(element), source });
    else truncated = true;
  }
  return { matches, truncated };
}
