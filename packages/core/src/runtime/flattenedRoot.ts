import { findPageCompositionRoot } from "@hyperframes/parsers/sub-composition-validity";

export { findPageCompositionRoot };

/**
 * Shared between the build-time bundler (htmlBundler) and the runtime
 * composition loader: when a sub-composition's inner root is flattened into
 * its host, these timing/identity attributes must be stripped and the
 * authored id preserved as data — identical semantics in both worlds.
 */

export const FLATTENED_INNER_ROOT_STRIP_ATTRS = [
  "data-composition-id",
  "data-composition-file",
  "data-start",
  "data-duration",
  "data-end",
  "data-track-index",
  "data-track",
  "data-composition-src",
  "data-hf-authored-duration",
  "data-hf-authored-end",
];

/** Strip timing attrs, demote the authored id, and mark the flattened root. */
export function markFlattenedInnerRoot(prepared: Element): void {
  const authoredRootId = prepared.getAttribute("id")?.trim();
  for (const attrName of FLATTENED_INNER_ROOT_STRIP_ATTRS) {
    prepared.removeAttribute(attrName);
  }
  if (authoredRootId) {
    prepared.removeAttribute("id");
    prepared.setAttribute("data-hf-authored-id", authoredRootId);
  }
  prepared.setAttribute("data-hf-inner-root", "true");
}

const ROOT_BOUNDARY_SELECTOR =
  "[data-hf-inner-root], [data-composition-file], [data-composition-src], [data-composition-id]";

function isInlineTemplateHost(host: Element, pageRoot: Element | null): boolean {
  const doc = host.ownerDocument;
  if (!doc || host === pageRoot) return false;
  const id =
    host.getAttribute("data-hf-original-composition-id") ??
    host.getAttribute("data-composition-id");
  if (!id) return false;
  const tpl = doc.getElementById(`${id}-template`);
  return Boolean(tpl && tpl.localName === "template" && !tpl.contains(host));
}

export function isMountHost(el: Element): boolean {
  const doc = el.ownerDocument;
  const pageRoot = doc ? findPageCompositionRoot(doc) : null;
  if (el === pageRoot) return false;
  return (
    el.hasAttribute("data-composition-file") ||
    el.hasAttribute("data-composition-src") ||
    isInlineTemplateHost(el, pageRoot)
  );
}

/** A preview's preserved root: the loader keeps a file's root, marked with that file, inside a host of the same id. */
function isPreservedInnerRoot(el: Element): boolean {
  const id = el.getAttribute("data-composition-id");
  const host = el.parentElement?.closest("[data-composition-id]");
  return Boolean(
    id &&
    el.hasAttribute("data-composition-file") &&
    host?.getAttribute("data-composition-id") === id,
  );
}

/** The mounted host owning a flattened or preserved sub-composition root, else null. */
export function mountedRootHost(node: Element): Element | null {
  if (node.hasAttribute("data-hf-inner-root")) {
    return (
      node.parentElement?.closest(
        "[data-composition-file], [data-composition-src], [data-composition-id]",
      ) ?? null
    );
  }
  if (!node.hasAttribute("data-composition-id") || isMountHost(node)) return null;
  const boundary = node.parentElement?.closest(ROOT_BOUNDARY_SELECTOR);
  if (!boundary || boundary.hasAttribute("data-hf-inner-root")) return null;
  // A timed host inside a preserved root (a composition nested in a sub-composition) is a host, not that root.
  return isMountHost(boundary) && !isPreservedInnerRoot(boundary) ? boundary : null;
}

/** Whether `node` is a mounted sub-composition's own root (flattened or preserved). */
export function isMountedCompositionRoot(node: Element): boolean {
  return node.hasAttribute("data-hf-inner-root") || mountedRootHost(node) !== null;
}
