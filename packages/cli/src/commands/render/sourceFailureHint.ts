import { terminalText } from "@hyperframes/core";
import { NOT_MEDIA_PAYLOAD, ownerFilesOf } from "@hyperframes/engine";

/**
 * What to do when the render stopped on a media source it could not use. The generic hint is
 * "Try --docker", which cannot help: a container reads the same file.
 */
const SOURCE_HINTS: Readonly<Record<string, string>> = {
  invalid_media:
    "FFmpeg could not read the file as a video. Check it with `ffprobe <file>`: a file that is still being written, or was cut short, fails this way. Render again once it is complete.",
  source_missing:
    "The video file is not there. Check the `src` of the <video> against the project folder.",
  truncated_decode:
    "The video file is damaged partway through. Check it with `ffmpeg -v error -i <file> -f null -`, then export it again or replace it.",
  download_not_found:
    "The video URL answered 404 or 410. Check the `src` of the <video>, or download the file into the project.",
};

function unreadableVideoHint(error: Error): string | null {
  if ((error as { mediaInputRejected?: unknown }).mediaInputRejected !== true) return null;
  const [owner] = ownerFilesOf(error);
  if (owner === undefined) return null;
  const file = terminalText(owner);
  return `FFmpeg could not read ${file} as a video. Check it with \`ffprobe "${file}"\`: a file that is empty, still being written, or was cut short fails this way. Render again once it is complete.`;
}

function textPayloadHint(error: Error): string | null {
  if ((error as { code?: unknown }).code !== NOT_MEDIA_PAYLOAD) return null;
  const files = ownerFilesOf(error)
    .map((file) => terminalText(file))
    .join(", ");
  return `Not media: ${files || "a file the composition links"}. It holds text, such as a web page saved by a failed download, a streaming playlist, or a playlist naming files outside its own folder. Use a video or audio file: download or export it again, or fix the \`src\`.`;
}

function unreadableAudioHint(error: Error): string | null {
  const { code, files } = error as { code?: unknown; files?: unknown };
  if (code !== "ASSET_MEDIA_TYPE_MISMATCH" || !Array.isArray(files)) return null;
  const audio = files.find((file) => file?.expected === "audio" && typeof file.path === "string");
  if (!audio) return null;
  return `Cannot read audio from ${terminalText(audio.path)}. If it plays elsewhere, check the file extension and rename it to match the format (for example, .mp3). Otherwise, replace it.`;
}

function missingAudioHint(error: Error): string | null {
  const { warnings } = error as { warnings?: unknown };
  if (!Array.isArray(warnings) || warnings.length === 0) return null;
  const notFound = warnings.every((warning) => {
    // `audioFailures` is a sample of the first 16 tracks; `failureReasons` covers them all.
    const reasons: unknown = warning?.details?.failureReasons;
    return (
      Array.isArray(reasons) &&
      reasons.length > 0 &&
      reasons.every((reason) => reason === "source_not_found")
    );
  });
  if (!notFound) return null;
  return "The render could not find or open a file for the <audio> named above. Check its `src`, that the file is inside the project folder, and that you have permission to read it.";
}

/** The hint for a source failure, or null when the failure is not one this can explain. */
export function sourceFailureHint(error: unknown): string | null {
  let seen: unknown = error;
  for (let depth = 0; depth < 5 && seen instanceof Error; depth++) {
    const fileHint =
      textPayloadHint(seen) ??
      unreadableVideoHint(seen) ??
      unreadableAudioHint(seen) ??
      missingAudioHint(seen);
    if (fileHint !== null) return fileHint;
    const { code, failures } = seen as { code?: unknown; failures?: unknown };
    if (code === "VIDEO_SOURCE_UNRENDERABLE" && Array.isArray(failures)) {
      const kinds = failures.map((failure: { kind?: unknown }) => String(failure?.kind));
      const hints = [...new Set(kinds.map((kind) => SOURCE_HINTS[kind]))];
      if (!hints.length || hints.some((hint) => hint === undefined)) return null;
      return hints.join(" ");
    }
    seen = seen.cause;
  }
  return null;
}
