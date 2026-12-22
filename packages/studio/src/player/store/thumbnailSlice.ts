import type { StoreApi } from "zustand";
import { readStudioUiPreferences, writeStudioUiPreferences } from "../../utils/studioUiPreferences";
import { defaultThumbnailMode, type ThumbnailMode } from "../lib/thumbnailPolicy";

/** Revision that moves every composition's thumbnails at once. */
const EVERY_COMPOSITION = "*";

/** The project folder as a changed path: any file in it may have changed. */
const WHOLE_PROJECT = ".";

/** Mounts may be written `./scene.html`; the server reports `scene.html`. */
function revisionKey(path: string): string {
  return (path.split(/[?#]/)[0] ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.?\//, "")
    .normalize("NFC");
}

export interface ThumbnailSlice {
  thumbnailMode: ThumbnailMode;
  /** Monotonic identity, per composition path, for persisted content shown by mounted thumbnails. */
  thumbnailRevisions: Readonly<Record<string, number>>;
  setThumbnailMode: (mode: ThumbnailMode) => void;
  /** Compositions or media files by project path; `null` moves every composition, `["."]` every media file. */
  bumpThumbnailRevisions: (paths: readonly string[] | null) => void;
}

export function thumbnailRevisionOf(
  revisions: Readonly<Record<string, number>>,
  compositionPath: string,
): number {
  return (revisions[EVERY_COMPOSITION] ?? 0) + (revisions[revisionKey(compositionPath)] ?? 0);
}

/** Unlike a composition's, a media file's revision stays put when a page changes. */
export function mediaRevisionOf(
  revisions: Readonly<Record<string, number>>,
  mediaPath: string,
): number {
  return (revisions[WHOLE_PROJECT] ?? 0) + (revisions[revisionKey(mediaPath)] ?? 0);
}

export function createThumbnailSlice(set: StoreApi<ThumbnailSlice>["setState"]): ThumbnailSlice {
  return {
    thumbnailMode: defaultThumbnailMode(readStudioUiPreferences().thumbnailMode),
    thumbnailRevisions: {},
    setThumbnailMode: (mode) => {
      writeStudioUiPreferences({ thumbnailMode: mode });
      set({ thumbnailMode: mode });
    },
    bumpThumbnailRevisions: (paths) =>
      set(({ thumbnailRevisions }) => {
        const next = { ...thumbnailRevisions };
        for (const path of paths?.map(revisionKey) ?? [EVERY_COMPOSITION]) {
          next[path] = (next[path] ?? 0) + 1;
        }
        return { thumbnailRevisions: next };
      }),
  };
}
