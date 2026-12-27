import { quantizePreviewProxyBox, type PreviewProxyBox } from "@hyperframes/core";
import {
  compositionRootSize,
  renderedCompositionRoot,
  renderedCompositionSize,
} from "@hyperframes/parsers";
import { parseHTML } from "@hyperframes/parsers/linkedom";

const DEFAULT_VIEWPORT = compositionRootSize(null);
const MAX_VIEWPORT_DIMENSION = 4096;

function viewportDimension(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.min(value, MAX_VIEWPORT_DIMENSION);
}

function declaredDimensions(root: Element | null): { width: number; height: number } | null {
  if (!root?.getAttribute("data-width") || !root.getAttribute("data-height")) return null;
  const size = compositionRootSize(root);
  const width = viewportDimension(size.width);
  const height = viewportDimension(size.height);
  return width && height ? { width, height } : null;
}

export function findCompositionDimensions(html: string): { width: number; height: number } | null {
  return declaredDimensions(parseHTML(html).document.querySelector("[data-composition-id]"));
}

export function findStageProxyBox(html: string): PreviewProxyBox | undefined {
  const stage = declaredDimensions(renderedCompositionRoot(html));
  return (stage && quantizePreviewProxyBox(stage.width, stage.height)) || undefined;
}

export function resolveCompositionViewportFromHtml(html: string): {
  width: number;
  height: number;
} {
  const { width, height } = renderedCompositionSize(html);
  return {
    width: viewportDimension(width) ?? DEFAULT_VIEWPORT.width,
    height: viewportDimension(height) ?? DEFAULT_VIEWPORT.height,
  };
}
