import { copyFileSync, linkSync, realpathSync, rmSync, statSync } from "node:fs";
import { extname } from "node:path";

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

/**
 * Give a video, audio or image file a second name at `target` instead of a second copy; when the link fails for any
 * reason, copy it. Returns false, having done nothing, for every other file: the caller copies those.
 */
export function placePlanMedia(source: string, target: string, relativePath: string): boolean {
  if (!LINKED_EXTENSIONS.has(extname(relativePath).toLowerCase())) return false;
  if (FOLDERS_THE_PLAN_WRITES.has(relativePath.split(/[\\/]/, 1)[0] ?? "")) return false;
  if (!statSync(source, { throwIfNoEntry: false })?.isFile()) return false;
  rmSync(target, { force: true });
  try {
    linkSync(realpathSync(source), target);
  } catch {
    copyFileSync(source, target);
  }
  return true;
}
