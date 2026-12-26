import { parseUrl } from "@hyperframes/core/parse-url";
import { decodeAudioWithin, headerSeconds, pcmRateFor } from "@hyperframes/core/audio-decode";
import { encodePreviewPath } from "../player/components/thumbnailUtils";
import { resolvePreviewRelative } from "./previewRelativePath";
import { buildProjectApiPath } from "./projectRouting";
import { fetchWithoutCredentials, studioApiFetch } from "./studioApiFetch";

type Source = { pid: string; relative: string } | "page" | "refused";

/** A session project file reads its PCM route; anything else on Studio's server is refused; the rest decode here. */
function sourceOf(url: string, pid: string | null): Source {
  const studio = window.location.origin;
  const relative = pid ? resolvePreviewRelative(url, pid, studio) : null;
  if (pid && relative) return { pid, relative };
  const parsed = parseUrl(url, studio);
  if (!parsed) return "refused";
  return parsed.protocol !== "blob:" && parsed.origin === studio ? "refused" : "page";
}

/** One analysis rate for files read together: pcmRateFor their longest; a length that cannot be read counts long. */
export async function analysisRateOf(urls: string[], pid: string | null): Promise<number> {
  const readable = urls.filter((url) => sourceOf(url, pid) !== "refused");
  const lengths = await Promise.all(readable.map((url) => headerSeconds(url)));
  return pcmRateFor(
    lengths.some((s) => s === null) ? Infinity : Math.max(0, ...(lengths as number[])),
  );
}

type OfflineContextAt = (rate: number) => BaseAudioContext;

/** `url`'s first channel at `rate` (what the fx read): the server's for a project file, else decoded here in budget. */
export async function readPcm(
  url: string,
  pid: string | null,
  rate: number,
  context: OfflineContextAt,
): Promise<Float32Array> {
  return (await readChannels(url, pid, rate, context, false))[0]!;
}

/** Every channel of `url` at `rate`, apart: beats sum each one's power, so out-of-phase stereo can't cancel. */
export const readPcmChannels = (
  url: string,
  pid: string | null,
  rate: number,
  context: OfflineContextAt,
) => readChannels(url, pid, rate, context, true);

async function readChannels(
  url: string,
  pid: string | null,
  rate: number,
  context: OfflineContextAt,
  all: boolean,
) {
  const source = sourceOf(url, pid);
  if (source === "refused") throw new Error("Studio audio from outside this project is not read");
  if (source === "page") {
    const decoded = await decodeAudioWithin(context(rate), url, {
      fetch: fetchWithoutCredentials,
    });
    const count = all ? decoded.numberOfChannels : 1;
    return Array.from({ length: count }, (_, c) => decoded.getChannelData(c));
  }
  const query = `?rate=${rate}${all ? "&channels=all" : ""}`;
  const response = await studioApiFetch(
    buildProjectApiPath(source.pid, `/pcm/${encodePreviewPath(source.relative)}`) + query,
  );
  if (!response.ok) throw new Error(`Audio request failed (${response.status})`);
  const count = Number(response.headers.get("x-channels")) || 1;
  const bytes = await response.arrayBuffer();
  const frames = Math.floor(bytes.byteLength / 4 / count);
  if (frames < 1) throw new Error("The server sent no audio samples");
  const interleaved = new Float32Array(bytes, 0, frames * count);
  if (count === 1) return [interleaved];
  return Array.from({ length: count }, (_, c) => {
    const channel = new Float32Array(frames);
    for (let i = 0; i < frames; i++) channel[i] = interleaved[i * count + c]!;
    return channel;
  });
}
