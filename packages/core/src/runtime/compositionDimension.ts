import { findPageCompositionRoot } from "@hyperframes/parsers/sub-composition-validity";
import { isHtmlElement } from "./domRealm";

/** A `data-width`/`data-height` length in CSS px as the stage lays it out, fractions kept. */
export function parseLayoutDimension(value: string | null | undefined): number | null {
  if (value == null || value.trim() === "") return null;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** The size the runtime reports to its host: whole px, read with `parseInt` as the renderer does. */
export function parseCompositionDimension(value: string | null | undefined): number | null {
  if (value == null || value.trim() === "") return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** The composition's size as a document alone gives it: the composition root's, else any element that declares both. */
export function readCompositionSizeFromDocument(
  doc: ParentNode | null | undefined,
): { width: number; height: number } | null {
  const root =
    doc?.querySelector("[data-composition-id][data-width][data-height]") ??
    doc?.querySelector("[data-width][data-height]");
  if (!root) return null;
  const width = parseCompositionDimension(root.getAttribute("data-width"));
  const height = parseCompositionDimension(root.getAttribute("data-height"));
  return width !== null && height !== null ? { width, height } : null;
}

export function findRootCompositionElement(doc: ParentNode = document): HTMLElement | null {
  if ("documentElement" in doc) {
    const found = findPageCompositionRoot(doc as Document);
    if (isHtmlElement(found)) return found;
  }
  const explicitRoot = doc.querySelector('[data-composition-id][data-root="true"]');
  if (isHtmlElement(explicitRoot)) return explicitRoot;
  return doc.querySelector<HTMLElement>("[data-composition-id]");
}
