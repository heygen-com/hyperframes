import { keptChild } from "@hyperframes/core/rich-text-sanitize";
import { isEditableTextLeaf, isHtmlElement } from "./domEditingDom";
import type { DomEditTextField } from "./domEditingTypes";

const isListed = (node: Node) =>
  node.nodeType === 3
    ? Boolean(node.textContent?.trim())
    : isHtmlElement(node) && isEditableTextLeaf(node);

function unlistedMarkup(node: ChildNode): string {
  if (node.nodeType === 3) return node.textContent ?? "";
  const kept = keptChild(node);
  if (kept) return kept;
  // A script made this one: its words stand in for the film's, an empty cursor for nothing.
  return isHtmlElement(node) && node.textContent?.trim() ? node.outerHTML : "";
}

/** What stands beside a listed node and is not listed itself. */
export function around(
  node: ChildNode,
): Pick<DomEditTextField, "unlistedBefore" | "unlistedAfter"> {
  let before = "";
  for (let at = node.previousSibling; at && !isListed(at); at = at.previousSibling)
    before = unlistedMarkup(at) + before;
  let after = "";
  let next = node.nextSibling;
  for (; next && !isListed(next); next = next.nextSibling) after += unlistedMarkup(next);
  return {
    ...(before && { unlistedBefore: before }),
    ...(!next && after && { unlistedAfter: after }),
  };
}
