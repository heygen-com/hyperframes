import type { CDPSession, Page, Protocol } from "puppeteer-core";
import { getCdpSession } from "./screenshotService.js";

const STYLE_ID = "__hf_scene_mask__";
const HIDDEN_ATTR = "data-hf-scene-mask-hidden";
const MASK_CSS = `[${HIDDEN_ATTR}~=self],[${HIDDEN_ATTR}~=self] *,[${HIDDEN_ATTR}~=before]::before,[${HIDDEN_ATTR}~=after]::after{visibility:hidden !important}`;

interface PaintedNode {
  backendNodeId: number;
  parent: number;
  id: string;
  pseudo: string;
  isElement: boolean;
  /** Chrome's own paint order; 0 when nothing of it is painted. */
  order: number;
}

type Hidden = { backendNodeId: number; part: "self" | "before" | "after" };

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

const named = (nodes: readonly PaintedNode[], id: string) =>
  new Set(nodes.flatMap((node, i) => (node.id === id ? [i] : [])));

/** What to hide so that only the scene and all that Chrome paints before it stay. */
function hiddenBeside(nodes: PaintedNode[], sceneId: string, otherId: string): Hidden[] {
  const scene = named(nodes, sceneId);
  const other = named(nodes, otherId);
  const topOf = (ids: ReadonlySet<number>) => Math.max(0, ...[...ids].map((i) => nodes[i]!.order));
  // A scene that is not painted itself stands where the one it blends with does.
  const top = topOf(scene) || topOf(other) || Infinity;
  const last = Math.max(-1, ...scene);
  const inScene = within(nodes, scene);
  const keeps = around(nodes, scene);

  const isAbove = ({ order }: PaintedNode, i: number) => order > top || (order === top && i > last);
  const hides = (node: PaintedNode, i: number) =>
    !inScene[i] && !keeps.has(i) && (other.has(i) || isAbove(node, i));

  const gone = new Set<number>();
  const hidden: Hidden[] = [];
  nodes.forEach((node, i) => {
    if (gone.has(node.parent)) gone.add(i);
    else if (node.pseudo === "before" || node.pseudo === "after") {
      const host = nodes[node.parent]!;
      if (hides(node, i)) hidden.push({ backendNodeId: host.backendNodeId, part: node.pseudo });
    } else if (node.isElement && hides(node, i)) {
      gone.add(i);
      hidden.push({ backendNodeId: node.backendNodeId, part: "self" });
    }
  });
  return hidden;
}

async function markHidden(client: CDPSession, { backendNodeId, part }: Hidden): Promise<void> {
  const { object } = await client.send("DOM.resolveNode", { backendNodeId });
  await client.send("Runtime.callFunctionOn", {
    objectId: object.objectId,
    functionDeclaration: `function (attr, part) {
      this.setAttribute(attr, ((this.getAttribute(attr) ?? "") + " " + part).trim());
    }`,
    arguments: [{ value: HIDDEN_ATTR }, { value: part }],
  });
  if (object.objectId) await client.send("Runtime.releaseObject", { objectId: object.objectId });
}

/**
 * Leaves one scene of a transition on the page with all that lies under it: hides the scene it blends
 * with, and whatever paints above it. Anything inside the scene keeps its own visibility.
 */
export async function applySceneMask(page: Page, sceneId: string, otherId: string): Promise<void> {
  const client = await getCdpSession(page);
  const snapshot = await client.send("DOMSnapshot.captureSnapshot", {
    computedStyles: [],
    includePaintOrder: true,
  });
  const hidden = hiddenBeside(paintedNodes(snapshot), sceneId, otherId);
  await Promise.all(hidden.map((node) => markHidden(client, node)));
  await page.evaluate(
    (styleId: string, css: string) => {
      const style = document.createElement("style");
      style.id = styleId;
      style.textContent = css;
      document.head.appendChild(style);
    },
    STYLE_ID,
    MASK_CSS,
  );
}

export async function removeSceneMask(page: Page): Promise<void> {
  await page.evaluate(
    (styleId: string, attr: string) => {
      document.getElementById(styleId)?.remove();
      for (const el of document.querySelectorAll(`[${attr}]`)) el.removeAttribute(attr);
    },
    STYLE_ID,
    HIDDEN_ATTR,
  );
}
