const OWNER_FILES = Symbol.for("hyperframes.ownerFiles");
const MAX_FILES = 3;
const MAX_CAUSES = 8;
/** The folders of the page's server that hold what the render wrote or copied in, not a project file. */
export const RENDER_FOLDERS = {
  remoteMedia: "_remote_media",
  animatedGif: "_animated_gif",
  heifImages: "_heif_images",
  runtimeAudio: "__hf_runtime_audio",
  videoFrames: "__hyperframes_video_frames",
  injectedFrames: "__hyperframes_video_frames__",
  outsideFiles: "hf-ext",
} as const;
const LINKED_CLIP_SOUND_SUFFIX = / \(audio file\)$/;
const renderFolders: ReadonlySet<string> = new Set(Object.values(RENDER_FOLDERS));

/** The project path of a file the page's own server sent, or undefined: no other address, inline file or folder has one. */
function projectPath(source: string, pageOrigin: string): string | undefined {
  if (!URL.canParse(source)) return undefined;
  const url = new URL(source);
  if (!/^https?:$/.test(url.protocol) || url.origin !== pageOrigin) return undefined;
  try {
    return decodeURIComponent(url.pathname.slice(1)) || undefined;
  } catch {
    return undefined;
  }
}

/** Keeps the project files behind `error` beside it. Not enumerable, so nothing that prints the error prints them. */
export function withOwnerFiles<E extends Error>(
  error: E,
  sources: readonly string[],
  pageOrigin: string,
): E {
  return withOwnerPaths(
    error,
    sources.flatMap((source) => projectPath(source, pageOrigin) ?? []),
  );
}

export function withOwnerPaths<E extends Error>(error: E, paths: readonly string[]): E {
  const owned = paths.filter((path) => !path.split("/").some((part) => renderFolders.has(part)));
  const files = [...new Set(owned.map((path) => path.replace(LINKED_CLIP_SOUND_SUFFIX, "")))].slice(
    0,
    MAX_FILES,
  );
  return Object.defineProperty(error, OWNER_FILES, { value: files, configurable: true });
}

/** Up to three project paths of the files that stopped a render, from `error` or what caused it. For its owner, not for logs. */
export function ownerFilesOf(error: unknown): string[] {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSES && current instanceof Error; depth++) {
    const files: unknown = Reflect.get(current, OWNER_FILES);
    if (Array.isArray(files) && files.length > 0) return [...files];
    current = current.cause;
  }
  return [];
}
