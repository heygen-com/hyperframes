import { isHtmlTemplate } from "@hyperframes/parsers/sub-composition-validity";
import { PICKER_INDEX_ATTR } from "../studioPreviewMark";

// A preview expands a template in several places and removes the original.
// Record the source occurrence before any host is filled, including the outside peers.
export function markTemplatePickIndices(document: Document): void {
  if (!document.querySelector("template[id]")) return;
  const groups = new Map<string, { marker: string; peers: Element[]; inTemplate: boolean }>();

  function visit(root: Document | Element): void {
    for (const el of root.querySelectorAll("[id],[data-hf-id],template")) {
      for (const name of ["id", "data-hf-id"] as const) {
        const marker = PICKER_INDEX_ATTR[name];
        el.removeAttribute(marker);
        const value = el.getAttribute(name);
        if (!value) continue;
        const key = name + ":" + value;
        let group = groups.get(key);
        if (!group) {
          group = { marker, peers: [], inTemplate: false };
          groups.set(key, group);
        }
        if (root !== document) group.inTemplate = true;
        group.peers.push(el);
      }
      // In linkedom the template's children are writable, its content is a copy.
      if (isHtmlTemplate(el)) visit(el);
    }
  }
  visit(document);
  for (const { marker, peers, inTemplate } of groups.values()) {
    if (inTemplate && peers.length > 1)
      peers.forEach((el, index) => el.setAttribute(marker, String(index)));
  }
}
