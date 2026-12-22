import { buildProjectApiPath } from "../../utils/projectRouting";
import { studioApiFetch } from "../../utils/studioApiFetch";
import { resolvePreviewRelative } from "../../utils/previewRelativePath";
import { atMediaRevision, revisionOf, withoutRevision } from "../lib/mediaRevision";
import { usePlayerStore } from "../store/playerStore";
import type { TimelineElement } from "../store/timelineElement";
import { clipSourcePeak, isPeakMap, type ClipSourceWindow, type PeakMap } from "./clipPeakRuns";
import { authoredSrcPath, encodePreviewPath, resolveMediaPreviewUrl } from "./thumbnailUtils";

type PeakMapRequest = { revision: number; stop: AbortController; answer: Promise<PeakMap | null> };
const peakMapRequests = new Map<string, PeakMapRequest>();

/** One fetch per file: a newer version ends the older's, whose callers get its answer. A bad answer is null. */
export function loadPeakMap(url: string): Promise<PeakMap | null> {
  const file = withoutRevision(url);
  const latest = peakMapRequests.get(file);
  const revision = revisionOf(url);
  if (latest && latest.revision >= revision) return latest.answer;
  const stop = new AbortController();
  const answer = studioApiFetch(url, { signal: stop.signal })
    .then((res) => (res.ok ? res.json() : null))
    .then((body: unknown) => (isPeakMap(body) ? body : null))
    .catch(() => null)
    .then((map) => (stop.signal.aborted ? (peakMapRequests.get(file)?.answer ?? null) : map));
  peakMapRequests.set(file, { revision, stop, answer });
  latest?.stop.abort();
  return answer;
}

/** The studio-server `/peaks/*` URL for a clip's project media, or undefined for outside media. */
export function clipPeaksUrl(src: string | undefined, projectId: string): string | undefined {
  const origin = window.location.origin;
  const relative = resolvePreviewRelative(
    resolveMediaPreviewUrl(authoredSrcPath(src ?? ""), projectId, origin),
    projectId,
    origin,
  );
  return relative
    ? buildProjectApiPath(projectId, `/peaks/${encodePreviewPath(relative)}`)
    : undefined;
}

export function clipSourceWindow(el: TimelineElement): ClipSourceWindow {
  return { mediaStart: el.playbackStart ?? 0, sourceSpan: el.duration * (el.playbackRate ?? 1) };
}

/** The clip's source peak, linear, over the part it plays; null when it cannot be measured. */
export async function measureClipSourcePeak(
  el: TimelineElement,
  projectId: string,
): Promise<number | null> {
  const url = clipPeaksUrl(el.src, projectId);
  const { thumbnailRevisions } = usePlayerStore.getState();
  const map = url ? await loadPeakMap(atMediaRevision(url, thumbnailRevisions)) : null;
  return map ? clipSourcePeak(map, clipSourceWindow(el)) : null;
}
