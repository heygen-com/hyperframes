import { keptChild } from "@hyperframes/core/rich-text-sanitize";
import { isEditableTextLeaf, isHtmlElement } from "./domEditingDom";
import type { DomEditTextField } from "./domEditingTypes";

const isListed = (node: Node) =>
  node.nodeType === 3
    ? Boolean(node.textContent?.trim())
    : isHtmlElement(node) && isEditableTextLeaf(node);

export const nameOf = (child: Element) =>
  keptChild(child, Array.from(child.parentElement!.children).indexOf(child));

function unlisted(from: Node | null, step: "previousSibling" | "nextSibling"): string {
  let markup = "";
  for (let at = from; at && !isListed(at); at = at[step]) {
    const own = unlistedMarkup(at);
    markup = step === "previousSibling" ? own + markup : markup + own;
  }
  return markup;
}

function unlistedMarkup(node: Node): string {
  if (node.nodeType === 3) return node.textContent ?? "";
  if (node.nodeType !== 1) return "";
  return nameOf(node as Element);
}

export function around(node: Node): Pick<DomEditTextField, "unlistedBefore" | "unlistedAfter"> {
  const before = unlisted(node.previousSibling, "previousSibling");
  const after = unlisted(node.nextSibling, "nextSibling");
  let next = node.nextSibling;
  while (next && !isListed(next)) next = next.nextSibling;
  return {
    ...(before && { unlistedBefore: before }),
    ...(!next && after && { unlistedAfter: after }),
  };
}
