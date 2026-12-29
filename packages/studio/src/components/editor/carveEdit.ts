import {
  HF_AUDIO_FX_ATTR,
  parseAudioFxChain,
  serializeAudioFxChain,
  type HfAudioFxChain,
} from "@hyperframes/core/audio-fx";
import { HF_AUDIO_CARVE_ATTR, type HfCarveSettings } from "@hyperframes/core/audio-carve";
import { parseAutomation, type HfAutomation } from "@hyperframes/core/audio-automation";
import { carveLanes, mintCarveNodes, type measureCarve } from "./useFxCarveNodes";
import { carveRemoval, withoutCarveLanes } from "./carveOutput";
import { automationAttrValue, HF_AUDIO_AUTOMATION_ATTR } from "./propertyPanelAutomation";
import type { TimelineAttributeValue } from "../../player/components/timelineCallbacks";

export type WriteCarve = import("./propertyPanelTypes").PropertyPanelProps["onSetAttributeQuiet"];

export function savedMix(read: (name: string) => string | null, removing = false) {
  const fx = read(HF_AUDIO_FX_ATTR);
  const raw = read(HF_AUDIO_AUTOMATION_ATTR);
  const chain: HfAudioFxChain = fx ? parseAudioFxChain(fx) : { version: 1, nodes: [] };
  const needLanes = !removing || chain.nodes.some((n) => n.fromCarve);
  const automation: HfAutomation =
    raw && needLanes ? parseAutomation(raw) : { version: 1, lanes: [] };
  return { chain, automation };
}

export function removeCarve(
  settings: (raw: string | null) => string | null,
): TimelineAttributeValue {
  return {
    also: [HF_AUDIO_FX_ATTR, HF_AUDIO_AUTOMATION_ATTR],
    resolve(read) {
      const { chain, automation } = savedMix(read, true);
      return {
        ...carveRemoval(chain, automation),
        [HF_AUDIO_CARVE_ATTR]: settings(read(HF_AUDIO_CARVE_ATTR)),
      };
    },
  };
}

export function carveKey(
  projectId: string | null,
  sourceFile: string | undefined,
  id: string | null | undefined,
) {
  return JSON.stringify([projectId, sourceFile || "index.html", id]);
}

const measuring = new Map<string, HfCarveSettings>();

export function cancelCarve(key: string) {
  measuring.delete(key);
}

export async function runCarve(
  key: string,
  settings: HfCarveSettings,
  measure: () => ReturnType<typeof measureCarve>,
  write: WriteCarve,
) {
  measuring.set(key, settings);
  try {
    const measured = await measure();
    if (measuring.get(key) !== settings) return false;
    if (!measured) return true;
    return await saveCarve(key, settings, measured, write);
  } finally {
    if (measuring.get(key) === settings) measuring.delete(key);
  }
}

async function saveCarve(
  key: string,
  settings: HfCarveSettings,
  measured: NonNullable<Awaited<ReturnType<typeof measureCarve>>>,
  write: WriteCarve,
) {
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
  return !superseded;
}
