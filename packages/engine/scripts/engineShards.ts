import {
  createTimeSequencer,
  packByMeasuredTime,
  relativeTestFileId,
} from "../../../scripts/vitest-time-sequencer";
import timings from "./engineTimings.json";

const SECONDS: Record<string, number> = timings;
const MEASURED = Object.values(SECONDS).sort((a, b) => a - b);
const DEFAULT_SECONDS = MEASURED.length ? (MEASURED[Math.floor(MEASURED.length / 2)] ?? 1) : 1;

export const engineSeconds = (id: string): number => SECONDS[id] ?? DEFAULT_SECONDS;

export const engineFileId = relativeTestFileId;

export { packByMeasuredTime };

export const EngineTimeSequencer = createTimeSequencer((id) => engineSeconds(id));
