import { type BigIntStats, copyFileSync, linkSync, realpathSync, rmSync, statSync } from "node:fs";
import { extname } from "node:path";
import { compareFiles } from "@hyperframes/core/file-id";
import { SourceFileChangedError } from "@hyperframes/engine";

// Kinds a render only reads. `.ts` (also TypeScript) and `.svg` (text that can carry scripts) are copied like a page.
const LINKED_EXTENSIONS: ReadonlySet<string> = new Set(
  (
    ".aac .aif .aiff .avi .avif .bmp .flac .gif .heic .heif .jpeg .jpg .m4a .m4v .mkv .mov .mp3 .mp4 " +
    ".mpeg .mpg .ogg .ogv .opus .png .tif .tiff .wav .webm .webp"
  ).split(" "),
);

// The plan writes its own files here, so a project folder of the same name must not lend it the user's bytes.
const FOLDERS_THE_PLAN_WRITES: ReadonlySet<string> = new Set([
  "__hyperframes_video_frames",
  "_remote_media",
  "__hf_runtime_audio",
]);

/** Whether a render only reads this file, so a plan or chunk may share its bytes with the project. */
export function isLinkedMediaPath(relativePath: string): boolean {
  return (
    LINKED_EXTENSIONS.has(extname(relativePath).toLowerCase()) &&
    !FOLDERS_THE_PLAN_WRITES.has(relativePath.split(/[\\/]/, 1)[0] ?? "")
  );
}

/** Files a plan or chunk reads through a hard link, and what each looked like when it started to. */
export class LinkedMedia {
  readonly #files = new Map<string, { name: string; owned: boolean; state: BigIntStats }>();

  record(path: string, name: string, owned: boolean): void {
    const state = fileState(path);
    if (state) this.#files.set(path, { name, owned, state });
  }

  /** The error for a file edited in place since `record`. One deleted or replaced is fine: the link keeps its bytes. */
  changeError(): SourceFileChangedError | undefined {
    const changed: string[] = [];
    const ownersChanged: string[] = [];
    for (const [path, { name, owned, state }] of this.#files) {
      const now = fileState(path);
      const edited = now?.size !== state.size || now.mtimeNs !== state.mtimeNs;
      if (!edited || !now || compareFiles(now, state) === "different") continue;
      changed.push(name);
      if (owned) ownersChanged.push(name);
    }
    return changed.length > 0 ? new SourceFileChangedError(changed, ownersChanged) : undefined;
  }

  assertUnchanged(): void {
    const error = this.changeError();
    if (error) throw error;
  }
}

// Not ctime: making or removing another link to the file changes that, with no edit.
const fileState = (path: string): BigIntStats | undefined =>
  statSync(path, { bigint: true, throwIfNoEntry: false });

/**
 * Give a video, audio or image file a second name at `target` instead of a second copy; when the link fails for any
 * reason, copy it. Returns false, having done nothing, for every other file: the caller copies those.
 */
export function placePlanMedia(
  source: string,
  target: string,
  relativePath: string,
  linked?: LinkedMedia,
): boolean {
  if (!isLinkedMediaPath(relativePath)) return false;
  if (!statSync(source, { throwIfNoEntry: false })?.isFile()) return false;
  rmSync(target, { force: true });
  try {
    const realSource = realpathSync(source);
    linkSync(realSource, target);
    linked?.record(realSource, relativePath, true);
  } catch {
    copyFileSync(source, target);
  }
  return true;
}
