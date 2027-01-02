import type { CDPSession, Page, Protocol } from "puppeteer-core";
import { getCdpSession } from "./screenshotService.js";

const STYLE_ID = "__hf_scene_mask__";
const MASK_ATTR = "data-hf-scene-mask";
const marked = (part: string) => `[${MASK_ATTR}~=${part}]`;
const UNDER_CSS = `${marked("self")},${marked("self")} *,${marked("before")}::before,${marked("after")}::after{visibility:hidden !important}
${marked("keep")}${marked("keep")}{visibility:visible !important}`;
const ALONE_CSS = `html,body{background:transparent !important}
body :not(${marked("alone")},${marked("alone")} *){visibility:hidden !important}
${marked("alone")}{visibility:visible !important}`;

interface PaintedNode {
  backendNodeId: number;
  parent: number;
  id: string;
  pseudo: string;
  isElement: boolean;
  /** Chrome's own paint order; 0 when nothing of it is painted. */
  order: number;
}

type Mark = { backendNodeId: number; part: "self" | "before" | "after" | "keep" };

const ELEMENT_NODE = 1;

function idOf(attributes: readonly number[], strings: readonly string[]): string {
  for (let i = 0; i < attributes.length; i += 2) {
    if (strings[attributes[i]!] === "id") return strings[attributes[i + 1]!] ?? "";
  }
  return "";
}

function paintedNodes(snapshot: Protocol.DOMSnapshot.CaptureSnapshotResponse): PaintedNode[] {
  const { strings } = snapshot;
  const { nodes, layout } = snapshot.documents[0]!;
  const orders = new Map<number, number>();
  layout.nodeIndex.forEach((node, box) => {
    if (!orders.has(node)) orders.set(node, layout.paintOrders?.[box] ?? 0);
  });
  const { index = [], value = [] } = nodes.pseudoType ?? {};
  const pseudos = new Map(index.map((node, i) => [node, strings[value[i]!] ?? ""]));
  return (nodes.backendNodeId ?? []).map((backendNodeId, i) => ({
    backendNodeId,
    parent: nodes.parentIndex?.[i] ?? -1,
    id: idOf(nodes.attributes?.[i] ?? [], strings),
    pseudo: pseudos.get(i) ?? "",
    isElement: nodes.nodeType?.[i] === ELEMENT_NODE,
    order: orders.get(i) ?? 0,
  }));
}

/** Whether each node is one of `marked` or inside one; parents come before their children. */
function within(nodes: readonly PaintedNode[], marked: ReadonlySet<number>): boolean[] {
  const inside: boolean[] = [];
  nodes.forEach((node, i) => inside.push(marked.has(i) || (inside[node.parent] ?? false)));
  return inside;
}

function around(nodes: readonly PaintedNode[], marked: ReadonlySet<number>): Set<number> {
  const ancestors = new Set<number>();
  for (const start of marked) {
    for (let i = nodes[start]!.parent; i >= 0; i = nodes[i]!.parent) ancestors.add(i);
  }
  return ancestors;
}

/** The elements with this id, without those inside an element that has the other one. */
function named(nodes: readonly PaintedNode[], id: string, otherId: string): Set<number> {
  const all = (wanted: string) =>
    new Set(nodes.flatMap((node, i) => (wanted && node.id === wanted ? [i] : [])));
  const found = all(id);
  const inOther = within(nodes, all(otherId));
  const apart = new Set([...found].filter((i) => !inOther[i]));
  return apart.size ? apart : found;
}

/** The mark for a node that is to look other than its parent; a kept pseudo-element needs none. */
function markOf(nodes: readonly PaintedNode[], node: PaintedNode, hidden: boolean): Mark[] {
  const { backendNodeId, isElement, pseudo, order } = node;
  if (pseudo === "before" || pseudo === "after") {
    return hidden ? [{ backendNodeId: nodes[node.parent]!.backendNodeId, part: pseudo }] : [];
  }
  if (!isElement) return [];
  if (hidden) return [{ backendNodeId, part: "self" }];
  return order > 0 ? [{ backendNodeId, part: "keep" }] : [];
}

/** What to mark so that only the scene and all that Chrome paints before it stay. */
function marksBeside(nodes: PaintedNode[], sceneId: string, otherId: string): Mark[] {
  const scene = named(nodes, sceneId, otherId);
  const other = named(nodes, otherId, sceneId);
  const topOf = (ids: ReadonlySet<number>) => Math.max(0, ...[...ids].map((i) => nodes[i]!.order));
  // A scene that is not painted itself stands where the one it blends with does.
  const top = topOf(scene) || topOf(other) || Infinity;
  const last = Math.max(-1, ...scene);
  const inScene = within(nodes, scene);
  const inOther = within(nodes, other);
  const keeps = around(nodes, scene);

  const isAbove = ({ order }: PaintedNode, i: number) => order > top || (order === top && i > last);
  const hides = (node: PaintedNode, i: number) =>
    !inScene[i] && !keeps.has(i) && (inOther[i] || isAbove(node, i));

  const inHidden: boolean[] = [];
  return nodes.flatMap((node, i) => {
    const hidden = hides(node, i);
    const parentHidden = inHidden[node.parent] ?? false;
    inHidden.push(parentHidden || (hidden && node.isElement && !node.pseudo));
    return hidden === parentHidden ? [] : markOf(nodes, node, hidden);
  });
}

async function mark(client: CDPSession, { backendNodeId, part }: Mark): Promise<void> {
  const { object } = await client.send("DOM.resolveNode", { backendNodeId });
  await client.send("Runtime.callFunctionOn", {
    objectId: object.objectId,
    functionDeclaration: `function (attr, part) {
      this.setAttribute(attr, ((this.getAttribute(attr) ?? "") + " " + part).trim());
    }`,
    arguments: [{ value: MASK_ATTR }, { value: part }],
  });
  if (object.objectId) await client.send("Runtime.releaseObject", { objectId: object.objectId });
}

async function addStyle(page: Page, css: string): Promise<void> {
  await page.evaluate(
    (styleId: string, text: string) => {
      const style = document.createElement("style");
      style.id = styleId;
      style.textContent = text;
      document.head.appendChild(style);
    },
    STYLE_ID,
    css,
  );
}

/** Leaves one scene on the page, over nothing. What is hidden in it stays hidden. */
export async function applySceneAloneMask(page: Page, sceneId: string): Promise<void> {
  await page.evaluate(
    (id: string, attr: string) => {
      for (const scene of document.querySelectorAll(`[id="${CSS.escape(id)}"]`)) {
        if (window.getComputedStyle(scene).visibility === "visible")
          scene.setAttribute(attr, "alone");
      }
    },
    sceneId,
    MASK_ATTR,
  );
  await addStyle(page, ALONE_CSS);
}

/** Leaves one scene of a transition on the page with all that lies under it, as the page paints them. */
export async function applySceneMask(page: Page, sceneId: string, otherId: string): Promise<void> {
  const client = await getCdpSession(page);
  const snapshot = await client.send("DOMSnapshot.captureSnapshot", {
    computedStyles: [],
    includePaintOrder: true,
  });
  const marks = marksBeside(paintedNodes(snapshot), sceneId, otherId);
  await Promise.all(marks.map((each) => mark(client, each)));
  await addStyle(page, UNDER_CSS);
}

export async function removeSceneMask(page: Page): Promise<void> {
  await page.evaluate(
    (styleId: string, attr: string) => {
      document.getElementById(styleId)?.remove();
      for (const el of document.querySelectorAll(`[${attr}]`)) el.removeAttribute(attr);
    },
    STYLE_ID,
    MASK_ATTR,
  );
}
