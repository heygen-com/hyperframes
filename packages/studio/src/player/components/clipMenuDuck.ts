import {
  HF_AUDIO_FX_ATTR,
  parseAudioFxChain,
  serializeAudioFxChain,
  type HfAudioFxChain,
} from "@hyperframes/core/audio-fx";
import {
  clipsOverlap,
  DEFAULT_CARVE,
  HF_AUDIO_CARVE_ATTR,
  normalizeCarveSettings,
  type HfCarveSettings,
} from "@hyperframes/core/audio-carve";
import { resolveCarveSourceIds } from "@hyperframes/core/audio-groups";
import { parseAutomation, type HfAutomation } from "@hyperframes/core/audio-automation";
import {
  carveBedRoles,
  carverAgainst,
  collectCarveCandidates,
  CARVE_ABORTED,
  isPromiseLike,
  resolveNextCarveSettings,
} from "../../components/editor/useFxCarveGrouping";
import {
  carveRemoval,
  resolveCarveVoices,
  withoutCarveLanes,
} from "../../components/editor/carveOutput";
import { carveLanes, measureCarve, mintCarveNodes } from "../../components/editor/useFxCarveNodes";
import { readClipClock } from "../../components/editor/clipAudioClock";
import {
  automationAttrValue,
  HF_AUDIO_AUTOMATION_ATTR,
} from "../../components/editor/propertyPanelAutomation";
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

function savedMix(read: (name: string) => string | null, removing = false) {
  const fx = read(HF_AUDIO_FX_ATTR);
  const raw = read(HF_AUDIO_AUTOMATION_ATTR);
  const chain: HfAudioFxChain = fx ? parseAudioFxChain(fx) : { version: 1, nodes: [] };
  const needLanes = !removing || chain.nodes.some((n) => n.fromCarve);
  const automation: HfAutomation =
    raw && needLanes ? parseAutomation(raw) : { version: 1, lanes: [] };
  return { chain, automation };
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

const measuring = new Map<string, HfCarveSettings>();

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
  const measured = await measureCarve(
    doc,
    voices,
    settings.strength,
    {
      src: bed.getAttribute("src"),
      start: bed.getAttribute("data-start"),
      clock: readClipClock((name) => bed.getAttribute(name)),
    },
    projectId,
  );
  if (!measured) return "ducked";
  let superseded = false;
  await write(HF_AUDIO_FX_ATTR, {
    also: [HF_AUDIO_AUTOMATION_ATTR],
    resolve(read): Record<string, string | null> {
      if (
        measuring.get(key) !== settings ||
        read(HF_AUDIO_CARVE_ATTR) !== JSON.stringify(settings)
      ) {
        superseded = true;
        return {};
      }
      const { chain, automation } = savedMix(read);
      const nodes = mintCarveNodes(chain, measured.carved, measured.duck);
      const lanes = carveLanes(
        nodes.carvedNodes,
        nodes.duckNode,
        measured.duck,
        measured.voiceMix,
        measured.bands,
        measured.sampleRate,
      );
      const carriedOver = withoutCarveLanes(automation, chain);
      return {
        [HF_AUDIO_FX_ATTR]: serializeAudioFxChain(nodes.next),
        [HF_AUDIO_AUTOMATION_ATTR]:
          automationAttrValue({ version: 1, lanes: [...carriedOver.lanes, ...lanes] }) || null,
      };
    },
  });
  return superseded ? null : "ducked";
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
  const key = JSON.stringify([projectId, sourceFile, bed.id]);
  if (!on) {
    await write(HF_AUDIO_CARVE_ATTR, {
      also: [HF_AUDIO_FX_ATTR, HF_AUDIO_AUTOMATION_ATTR],
      resolve(read) {
        const { chain, automation } = savedMix(read, true);
        const raw = read(HF_AUDIO_CARVE_ATTR);
        const current = raw ? normalizeCarveSettings(JSON.parse(raw)) : DEFAULT_CARVE;
        return {
          ...carveRemoval(chain, automation),
          [HF_AUDIO_CARVE_ATTR]: JSON.stringify({ ...current, enabled: false }),
        };
      },
    });
    measuring.delete(key);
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
  measuring.set(key, settings);
  try {
    return await writeMeasuredCarve(key, doc, bed, settings, write, projectId);
  } finally {
    if (measuring.get(key) === settings) measuring.delete(key);
  }
}
