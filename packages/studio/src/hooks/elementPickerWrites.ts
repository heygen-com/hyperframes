import { compositionPathOfPreviewUrl } from "../player/components/CompositionThumbnail";
import { previewFrameOpaque } from "../player/lib/previewChannel";
import {
  describePreviewElements,
  editPreviewElement,
  previewElementSourceFile,
  queryPreviewElements,
} from "../player/lib/previewElements";
import { getSourceFileForElement } from "../components/editor/domEditingDom";

export const previewedPath = (iframe: HTMLIFrameElement) =>
  compositionPathOfPreviewUrl(iframe.getAttribute("src") ?? "");

export interface PickedSource {
  hfId: string | null;
  ownFile: string;
}

export interface PickedWrite {
  live: (el: HTMLElement) => void;
  sealed: Parameters<typeof editPreviewElement>[2];
}

/** Draws `write` on the frame's first `selector` match; the element's source, or null when nothing was drawn. */
export function writePicked(
  iframe: HTMLIFrameElement,
  selector: string,
  write: PickedWrite,
): PickedSource | null | Promise<PickedSource | null> {
  if (previewFrameOpaque(iframe)) return writeSealedPicked(iframe, selector, write.sealed);
  try {
    const el = iframe.contentDocument?.querySelector<HTMLElement>(selector);
    if (!el) return null;
    write.live(el);
    const ownFile = getSourceFileForElement(el, previewedPath(iframe)).sourceFile;
    return { hfId: el.getAttribute("data-hf-id"), ownFile };
  } catch {
    return null;
  }
}

async function writeSealedPicked(
  iframe: HTMLIFrameElement,
  selector: string,
  edit: PickedWrite["sealed"],
): Promise<PickedSource | null> {
  const handle = (await queryPreviewElements(iframe, selector))?.matches[0]?.handle;
  const [element] = (handle && (await describePreviewElements(iframe, [handle]))) || [];
  if (!element || !(await editPreviewElement(iframe, element.handle, edit).drawn)) return null;
  const hfId = element.attributes.find(([name]) => name === "data-hf-id")?.[1] ?? null;
  return { hfId, ownFile: previewElementSourceFile(element, previewedPath(iframe)) };
}

export interface PendingWrite {
  hostSource: string | undefined;
  writes: string[];
}

export function settlePendingWrites(
  pending: Map<string, PendingWrite>,
  files: Record<string, string> | undefined,
): void {
  for (const [path, write] of pending) {
    const hostSource = files?.[path];
    if (hostSource === write.hostSource) continue;
    const caughtUpTo = hostSource === undefined ? -1 : write.writes.indexOf(hostSource);
    if (caughtUpTo < 0 || caughtUpTo === write.writes.length - 1) {
      pending.delete(path);
    } else {
      write.hostSource = hostSource;
      write.writes = write.writes.slice(caughtUpTo + 1);
    }
  }
}

export function withPendingWrites(
  files: Record<string, string>,
  pending: Map<string, PendingWrite>,
): Record<string, string> {
  const merged = { ...files };
  for (const [path, write] of pending) merged[path] = write.writes.at(-1) ?? merged[path];
  return merged;
}

export function recordPendingWrite(
  pending: Map<string, PendingWrite>,
  path: string,
  hostSource: string | undefined,
  after: string,
): void {
  const write = pending.get(path) ?? { hostSource, writes: [] };
  write.writes.push(after);
  pending.set(path, write);
}
