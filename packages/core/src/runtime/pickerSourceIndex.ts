import { templateContent } from "@hyperframes/parsers/sub-composition-validity";
import { PICKER_INDEX_ATTR, previewElementSourceHost } from "../studioPreviewMark";
import { escapeCssString } from "./editingElement";

const inlineTemplateRoots = new WeakMap<Element, { host: Element; template: Element }>();

// A matching template can coexist with a filled host the loader skips.
export function recordInlineTemplate(host: Element, template: Element): void {
  for (const child of host.children) inlineTemplateRoots.set(child, { host, template });
}

function inlineMount(el: Element, file: Element | null) {
  for (let node: Element | null = el; node && node !== file; node = node.parentElement) {
    const mount = inlineTemplateRoots.get(node);
    if (mount && node.parentElement === mount.host) return mount;
  }
  return null;
}

// Count a template once, where it was written. Substitute the picked mount for
// its template so the element's position belongs to the file, even in a sealed frame.
export function pickerSourceIndex(el: Element): number | undefined {
  const name = el.id ? "id" : "data-hf-id";
  const value = el.getAttribute(name);
  if (!value) return undefined;
  const bundled = el.getAttribute(PICKER_INDEX_ATTR[name]);
  if (bundled !== null && /^\d+$/.test(bundled)) return Number(bundled);
  const file = previewElementSourceHost(el);
  const key = `[${name}="${escapeCssString(value)}"]`;
  const matches = (file ?? el.ownerDocument).querySelectorAll(`${key},template`);
  if (matches.length < 2) return undefined;
  const mount = inlineMount(el, file);
  const peers = Array.from(matches).flatMap((node) => {
    if (previewElementSourceHost(node) !== file || inlineMount(node, file)) return [];
    const source = node === mount?.template ? mount.host : templateContent(node);
    return source ? Array.from(source.querySelectorAll(key)) : [node];
  });
  const index = peers.indexOf(el);
  return peers.length > 1 && index >= 0 ? index : undefined;
}
