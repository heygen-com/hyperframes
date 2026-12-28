import {
  clipsOverlap,
  DEFAULT_CARVE,
  HF_AUDIO_CARVE_ATTR,
  normalizeCarveSettings,
  type HfCarveSettings,
} from "@hyperframes/core/audio-carve";
import { resolveCarveSourceIds } from "@hyperframes/core/audio-groups";
import {
  cancelCarve,
  carveKey,
  removeCarve,
  runCarve,
  savedMix,
} from "../../components/editor/carveEdit";
import {
  carveBedRoles,
  carverAgainst,
  collectCarveCandidates,
  CARVE_ABORTED,
  isPromiseLike,
  resolveNextCarveSettings,
} from "../../components/editor/useFxCarveGrouping";
import { resolveCarveVoices } from "../../components/editor/carveOutput";
import { measureCarve } from "../../components/editor/useFxCarveNodes";
import { readClipClock } from "../../components/editor/clipAudioClock";
import { spanOf } from "../../components/editor/propertyPanelAudioFxGroupUtils";

import type { TimelineAttributeValue } from "./timelineCallbacks";

export type WriteBedAttribute = (attr: string, value: TimelineAttributeValue) => Promise<void>;
export type GroupClips = (clipIds: readonly string[], groupId: string) => Promise<void>;

export function readBedCarve(bed: Element): HfCarveSettings | null {
  const raw = bed.getAttribute(HF_AUDIO_CARVE_ATTR);
  if (!raw) return null;
  try {
    return normalizeCarveSettings(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function isDuckableBed(bed: Element | null): bed is Element {
  if (bed === null || !carveBedRoles(bed.id, bed).couldBeBed) return false;
  return carverAgainst(bed.ownerDocument, bed.id) === null;
}

/** Every overlapping clip with speech, including a video's own sound; never the bed itself. */
export function duckVoiceSources(doc: Document, bed: Element): string[] {
  const bedSpan = spanOf(bed.getAttribute("data-start"), bed.getAttribute("data-duration"));
  const others = Array.from(doc.querySelectorAll("audio[id], video[id]")).filter(
    (el) => el.id !== bed.id,
  );
  const overlaps = (el: Element) =>
    clipsOverlap(bedSpan, spanOf(el.getAttribute("data-start"), el.getAttribute("data-duration")));
  return collectCarveCandidates(doc, others, overlaps, bed.id)
    .filter((candidate) => candidate.kind === "voice" || candidate.kind === "unknown")
    .map((candidate) => candidate.id);
}

export function offersDuck(doc: Document | null, bed: Element | null): boolean {
  if (!doc || !isDuckableBed(bed)) return false;
  return readBedCarve(bed)?.enabled === true || duckVoiceSources(doc, bed).length > 0;
}

async function writeMeasuredCarve(
  key: string,
  doc: Document,
  bed: Element,
  settings: HfCarveSettings,
  write: WriteBedAttribute,
  projectId: string,
): Promise<"ducked" | null> {
  const expanded = resolveCarveSourceIds(doc, settings.sources).filter((id) => id !== bed.id);
  const voices = resolveCarveVoices(doc, expanded);
  if (voices.length === 0) return "ducked";
  const current = await runCarve(
    key,
    settings,
    () =>
      measureCarve(
        doc,
        voices,
        settings.strength,
        {
          src: bed.getAttribute("src"),
          start: bed.getAttribute("data-start"),
          clock: readClipClock((name) => bed.getAttribute(name)),
        },
        projectId,
      ),
    write,
  );
  return current ? "ducked" : null;
}

export type DuckOutcome = "ducked" | "no-voice" | "aborted" | "off";

/**
 * Switch the carve on a music bed. On: carve against every overlapping voice at
 * core's default strength (several voices are grouped first, as the carve lint
 * requires). Off: `enabled:false`, which drops the generated filters and lanes.
 */
export async function setDuckUnderVoice(
  doc: Document,
  bed: Element,
  on: boolean,
  write: WriteBedAttribute,
  projectId: string,
  groupClips?: GroupClips,
  sourceFile = "index.html",
): Promise<DuckOutcome | null> {
  const key = carveKey(projectId, sourceFile, bed.id);
  if (!on) {
    await write(
      HF_AUDIO_CARVE_ATTR,
      removeCarve((raw) => {
        const current = raw ? normalizeCarveSettings(JSON.parse(raw)) : DEFAULT_CARVE;
        return JSON.stringify({ ...current, enabled: false });
      }),
    );
    cancelCarve(key);
    return "off";
  }
  const sources = duckVoiceSources(doc, bed);
  if (sources.length === 0) return "no-voice";
  const resolved = resolveNextCarveSettings({ ...DEFAULT_CARVE, sources }, doc, groupClips);
  const settings = isPromiseLike(resolved) ? await resolved : resolved;
  if (settings === CARVE_ABORTED || settings === null) return "aborted";
  await write(HF_AUDIO_CARVE_ATTR, {
    also: [],
    resolve(read) {
      savedMix(read);
      return { [HF_AUDIO_CARVE_ATTR]: JSON.stringify(settings) };
    },
  });
  return writeMeasuredCarve(key, doc, bed, settings, write, projectId);
}
