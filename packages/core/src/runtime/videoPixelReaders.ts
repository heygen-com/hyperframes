import { pageDrawsVideo } from "./pageDrawsVideo";
import { readMediaRenderId } from "./renderFrameSibling";

const readers = new Set<HTMLVideoElement>();

export function noteVideoPixelReader(video: HTMLVideoElement): void {
  const page = window as { __HF_EXPORT_RENDER_SEEK_CONFIG?: unknown };
  if (page.__HF_EXPORT_RENDER_SEEK_CONFIG) readers.add(video);
}

/** Null: no video on the page was read, and its scripts do not look like they will draw one. */
export function videoPixelReaders(): string[] | null {
  const read = [...readers].filter((video) => video.isConnected);
  if (read.length === 0 && !pageDrawsVideo()) return null;
  return read.flatMap((video) => readMediaRenderId(video) || []);
}
