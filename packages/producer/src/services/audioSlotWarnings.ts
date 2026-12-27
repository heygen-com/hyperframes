import { redactUrlQueryStrings } from "@hyperframes/core";
import { shownFile } from "@hyperframes/engine";

export interface ShortenedAudioSlot {
  id: string;
  src: string;
  /** The slot's `data-duration`. */
  duration: number;
  /** The media length the slot is shortened to. */
  maxDuration: number;
}

const NAMED_IDS = 3;

/** One warning per source and slot length, naming the first clips and counting the rest. */
export function shortenedAudioSlotWarnings(slots: ShortenedAudioSlot[]): string[] {
  const groups = new Map<string, ShortenedAudioSlot[]>();
  for (const slot of slots) {
    const key = [slot.src, slot.maxDuration.toFixed(2), slot.duration.toFixed(2)].join("\0");
    groups.set(key, [...(groups.get(key) ?? []), slot]);
  }
  return [...groups.values()].map((group) => {
    const { src, duration, maxDuration } = group[0]!;
    const named = group
      .slice(0, NAMED_IDS)
      .map((slot) => `"${slot.id}"`)
      .join(", ");
    const more = group.length > NAMED_IDS ? ` and ${group.length - NAMED_IDS} more` : "";
    const [slotDuration, shortened] =
      group.length === 1
        ? ["its data-duration is", "the slot is"]
        : [`the data-duration of all ${group.length} is`, "each slot is"];
    return (
      `[compile] Audio ${named}${more} (${shownFile(redactUrlQueryStrings(src))}) is ${maxDuration.toFixed(2)}s but ` +
      `${slotDuration} ${duration.toFixed(2)}s, so ${shortened} shortened to the media ` +
      `length. Set data-duration to ~${maxDuration.toFixed(2)}s, trim data-media-start, ` +
      `or use a longer/looping source if that isn't intended.`
    );
  });
}
