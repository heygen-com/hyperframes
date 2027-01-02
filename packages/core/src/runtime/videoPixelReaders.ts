import { readMediaRenderId } from "./renderFrameSibling";

const readers = new Set<HTMLVideoElement>();

export function noteVideoPixelReader(video: HTMLVideoElement): void {
  const page = window as { __HF_EXPORT_RENDER_SEEK_CONFIG?: unknown };
  if (page.__HF_EXPORT_RENDER_SEEK_CONFIG) readers.add(video);
}

/** Null: the page cannot be drawing a video, having read none and having no canvas but the runtime's (`__hf`). */
export function videoPixelReaders(): string[] | null {
  if (readers.size === 0 && !document.querySelector('canvas:not([id^="__hf_"])')) return null;
  return [...readers].flatMap((video) => (video.isConnected && readMediaRenderId(video)) || []);
}
