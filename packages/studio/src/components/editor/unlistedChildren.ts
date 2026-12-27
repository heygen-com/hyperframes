import { keptChild } from "@hyperframes/core/rich-text-sanitize";
import { isEditableTextLeaf, isHtmlElement } from "./domEditingDom";
import type { DomEditTextField } from "./domEditingTypes";

const isListed = (node: Node) =>
  node.nodeType === 3
    ? Boolean(node.textContent?.trim())
    : isHtmlElement(node) && isEditableTextLeaf(node);

/** What stands beside a listed node and is not listed itself. */
export function around(
  node: ChildNode,
  names: Map<ChildNode, string>,
): Pick<DomEditTextField, "unlistedBefore" | "unlistedAfter"> {
  const markupOf = (at: ChildNode) => {
    if (at.nodeType === 3) return at.textContent ?? "";
    // A script made one without a name: its words stand in for the film's, an empty cursor for nothing.
    const words = isHtmlElement(at) && at.textContent?.trim() ? at.outerHTML : "";
    return keptChild(names.get(at)) ?? words;
  };
  let before = "";
  for (let at = node.previousSibling; at && !isListed(at); at = at.previousSibling)
    before = markupOf(at) + before;
  let after = "";
  let next = node.nextSibling;
  for (; next && !isListed(next); next = next.nextSibling) after += markupOf(next);
  return {
    ...(before && { unlistedBefore: before }),
    ...(!next && after && { unlistedAfter: after }),
  };
}
