import { useMemo } from "react";
import { usePlayerStore } from "../store/playerStore";
import { mediaRevisionOf } from "../store/thumbnailSlice";
import { PREVIEW_PATH } from "./frameToken";

const FILE_ROUTE = /^\/api\/projects\/[^/]+\/(?:preview|waveform|peaks)\/(.+)$/;

function projectFileOf(url: string): string | null {
  try {
    const { origin, pathname } = new URL(url, window.location.origin);
    const file =
      origin === window.location.origin &&
      FILE_ROUTE.exec(pathname.replace(PREVIEW_PATH, "$1/preview"))?.[1];
    return file ? decodeURIComponent(file) : null;
  } catch {
    return null; // expected: an address the browser can't read names no project file
  }
}

function withRevision(url: string, revision: number): string {
  if (revision === 0) return url;
  const [address = "", ...hash] = url.split("#");
  const query = `${address.includes("?") ? "&" : "?"}revision=${revision}`;
  return [address + query, ...hash].join("#");
}

/** The address every revision of a file shares, for what tells its versions apart by itself. */
export const withoutRevision = (url: string): string => url.replace(/[?&]revision=\d+(?=#|$)/, "");

/** A project file's address, new after each change to the file: every cache on the way is keyed by address. */
export function atMediaRevision(url: string, revisions: Readonly<Record<string, number>>): string {
  const file = projectFileOf(url);
  return file === null ? url : withRevision(url, mediaRevisionOf(revisions, file));
}

/** `url` at its file's revision, drawn again when that file changes. */
export function useMediaRevision<T extends string | undefined>(url: T): T | string {
  const file = useMemo(() => (url ? projectFileOf(url) : null), [url]);
  const revision = usePlayerStore((state) =>
    file === null ? 0 : mediaRevisionOf(state.thumbnailRevisions, file),
  );
  return url && withRevision(url, revision);
}
