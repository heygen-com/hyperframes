import { createTimeSequencer, relativeTestFileId } from "../../../scripts/vitest-time-sequencer";
import timings from "./cliTimings.json";

const SECONDS: Record<string, number> = timings;
const DEFAULT_UNIT_SECONDS = 0.2;
const DEFAULT_SERIAL_SECONDS = 3;

export const cliSeconds = (id: string, serial = false): number =>
  SECONDS[id] ?? (serial ? DEFAULT_SERIAL_SECONDS : DEFAULT_UNIT_SECONDS);

export const cliFileId = relativeTestFileId;

export const CliTimeSequencer = createTimeSequencer(cliSeconds);
