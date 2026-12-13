/**
 * Studio's selection chrome painted inside a sealed frame during a drag, in the same turn as the layer's draft.
 * Studio owns the look (a copy sent as data); it lives in a closed shadow root that exists only during the drag.
 */
const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  Object.prototype.toString.call(value) === "[object Object]";

export type EditingDragChromeTag = "div" | "span" | "svg" | "path";
/** One node of Studio's chrome: `look` is its computed paint, set once; `children` in document order. */
export type EditingDragChromeNode = {
  tag: EditingDragChromeTag;
  look: Record<string, string>;
  attrs?: Record<string, string>;
  children?: EditingDragChromeNode[];
};
/** `place` is each node's inline style this step, in document order; `origin` and `scale` map overlay px
 * to the frame's (frame = (overlay - origin) / scale). `nodes` (re)mounts the copy; null clears it. */
export type EditingDragChrome = {
  origin: { x: number; y: number };
  scale: { x: number; y: number };
  place: Array<Record<string, string>>;
  nodes?: EditingDragChromeNode[];
} | null;

export const MAX_DRAG_CHROME_NODES = 64;
export const MAX_DRAG_CHROME_BYTES = 32_768;
const MAX_DEPTH = 6;
const MAX_PROPS = 48;
const TAGS: readonly string[] = ["div", "span", "svg", "path"];
const ATTRS: readonly string[] = [
  "d",
  "viewBox",
  "fill",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "width",
  "height",
];
const PROP_NAME = /^-?[a-z][a-z0-9-]{0,63}$/;
// Paint only: nothing in the copy may make the frame fetch, nor a CSS escape that spells a fetch.
const FETCHES = /\\|url\(|image\(|image-set\(|src\(/i;

const isText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max;

function isMap(value: unknown, name: (key: string) => boolean): value is Record<string, string> {
  if (!isPlainRecord(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= MAX_PROPS &&
    entries.every(([key, v]) => name(key) && isText(v, 512) && !FETCHES.test(v))
  );
}

const isStyleMap = (value: unknown) => isMap(value, (key) => PROP_NAME.test(key));

function nodesWithin(nodes: unknown, depth: number, count: { n: number }): boolean {
  if (!Array.isArray(nodes) || depth > MAX_DEPTH) return false;
  return nodes.every((node) => {
    if (!isPlainRecord(node) || ++count.n > MAX_DRAG_CHROME_NODES) return false;
    const { tag, look, attrs, children, ...rest } = node;
    return (
      !Object.keys(rest).length &&
      TAGS.includes(tag as string) &&
      isStyleMap(look) &&
      (attrs === undefined || isMap(attrs, (key) => ATTRS.includes(key))) &&
      (children === undefined || nodesWithin(children, depth + 1, count))
    );
  });
}

const isPair = (value: unknown, positive: boolean) =>
  isPlainRecord(value) &&
  Object.keys(value).sort().join() === "x,y" &&
  [value.x, value.y].every((n) => Number.isFinite(n) && (!positive || (n as number) > 0));

/** The chrome a draft request carries, or undefined when it is malformed or over the caps. */
export function parseDragChrome(value: unknown): EditingDragChrome | undefined {
  if (value === null) return null;
  if (!isPlainRecord(value)) return undefined;
  const { origin, scale, place, nodes, ...rest } = value;
  const count = { n: 0 };
  const valid = [
    !Object.keys(rest).length,
    isPair(origin, false),
    isPair(scale, true),
    Array.isArray(place) && place.length <= MAX_DRAG_CHROME_NODES && place.every(isStyleMap),
    nodes === undefined ||
      (nodesWithin(nodes, 1, count) && JSON.stringify(nodes).length <= MAX_DRAG_CHROME_BYTES),
  ];
  return valid.includes(false) ? undefined : (value as EditingDragChrome);
}

const SVG_NS = "http://www.w3.org/2000/svg";
const HOST_MARKS = [
  "data-hf-ignore",
  "data-hyperframes-ignore",
  "data-hyperframes-picker-ignore",
  "data-layout-ignore",
] as const;

let host: HTMLElement | null = null;
let plane: HTMLElement | null = null;
let placed: Array<HTMLElement | SVGElement> = [];
let looks: Array<Record<string, string>> = [];
let places: Array<Record<string, string>> = [];
let planeAt = "";

export const isDragChromeHost = (element: Element): boolean => element === host;

function build(node: EditingDragChromeNode, into: Node): void {
  const element =
    node.tag === "svg" || node.tag === "path"
      ? document.createElementNS(SVG_NS, node.tag)
      : document.createElement(node.tag);
  for (const [name, value] of Object.entries(node.attrs ?? {})) element.setAttribute(name, value);
  writeStyle(element, node.look);
  element.style.setProperty("pointer-events", "none", "important");
  placed.push(element);
  looks.push(node.look);
  places.push({});
  into.appendChild(element);
  for (const child of node.children ?? []) build(child, element);
}

function mount(nodes: readonly EditingDragChromeNode[]): void {
  clearDragChrome();
  host = document.createElement("div");
  for (const mark of HOST_MARKS) host.setAttribute(mark, "");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText =
    "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:visible";
  const root = host.attachShadow({ mode: "closed" });
  plane = document.createElement("div");
  plane.style.cssText = "position:absolute;left:0;top:0;transform-origin:0 0";
  root.appendChild(plane);
  for (const node of nodes) build(node, plane);
  document.documentElement.appendChild(host);
}

function writeStyle(element: HTMLElement | SVGElement, props: Record<string, string>): void {
  for (const [name, value] of Object.entries(props)) element.style.setProperty(name, value);
}

/** Place properties that overlap none of the others, so each can be rewritten alone after the look. */
const WRITTEN_ALONE = new Set([
  "left",
  "top",
  "right",
  "bottom",
  "width",
  "height",
  "transform",
  "transform-origin",
  "opacity",
  "clip-path",
  "cursor",
  "touch-action",
]);

function writeNode(i: number, place: Record<string, string>): void {
  const element = placed[i]!;
  element.removeAttribute("style");
  writeStyle(element, looks[i]!);
  writeStyle(element, place);
  element.style.setProperty("pointer-events", "none", "important");
}

/** Writes one property on its own; false when the browser took no value, which only a fresh draw resolves. */
function writeAlone(i: number, name: string, value: string): boolean {
  const { style } = placed[i]!;
  style.removeProperty(name);
  style.setProperty(name, value);
  return style.getPropertyValue(name) !== "";
}

function writeMovedPlace(i: number, next: Record<string, string>): void {
  const last = places[i]!;
  places[i] = next;
  const names = Object.keys(next);
  const sameNames =
    names.length === Object.keys(last).length && names.every((name) => name in last);
  const moved = names.filter((name) => last[name] !== next[name]);
  if (sameNames && !moved.length && names.join() === Object.keys(last).join()) return;
  if (!sameNames || !names.every((name) => WRITTEN_ALONE.has(name))) return writeNode(i, next);
  if (!moved.every((name) => writeAlone(i, name, next[name]!))) writeNode(i, next);
}

/** Mounts, places or clears the chrome in the drafts' turn; false when this place fits no mounted copy. */
export function drawDragChrome(chrome: EditingDragChrome): boolean {
  if (chrome === null) {
    clearDragChrome();
    return true;
  }
  if (chrome.nodes) mount(chrome.nodes);
  if (!plane || chrome.place.length !== placed.length) return false;
  const { origin, scale } = chrome;
  const transform = `scale(${1 / scale.x}, ${1 / scale.y}) translate(${-origin.x}px, ${-origin.y}px)`;
  if (planeAt !== transform) plane.style.setProperty("transform", (planeAt = transform));
  chrome.place.forEach((next, i) => writeMovedPlace(i, next));
  return true;
}

export function clearDragChrome(): void {
  host?.remove();
  host = plane = null;
  placed = [];
  looks = [];
  places = [];
  planeAt = "";
}

/** Runs `read` with the chrome host out of the document, so nothing it reads carries it. */
export function withoutDragChrome<T>(read: () => T): T {
  const mounted = host;
  if (!mounted?.isConnected) return read();
  const html = document.documentElement;
  const next = mounted.nextSibling;
  mounted.remove();
  try {
    return read();
  } finally {
    if (host === mounted) html.insertBefore(mounted, next?.parentNode === html ? next : null);
  }
}
