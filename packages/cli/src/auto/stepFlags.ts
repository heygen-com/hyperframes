import { parseArgs } from "node:util";
import type { NextArgs } from "./next.js";
import { StepUsageError } from "./stepCommands.js";

const OPTIONS = {
  work: { type: "string" },
  project: { type: "string" },
  library: { type: "string" },
  out: { type: "string" },
  style: { type: "string" },
  note: { type: "string" },
  "run-id": { type: "string" },
  plan: { type: "string" },
  fit: { type: "string" },
  part: { type: "string" },
  again: { type: "string" },
  last: { type: "boolean" },
  recheck: { type: "boolean" },
  id: { type: "string" },
  file: { type: "string" },
  json: { type: "boolean" },
  transcript: { type: "string" },
  brand: { type: "string" },
  "until-ms": { type: "string" },
  stay: { type: "boolean" },
} as const;

/** The flags of the steps bundle; one it does not know is the caller's mistake. */
export function flagsOf(args: string[]) {
  try {
    return parseArgs({ args, options: OPTIONS, allowPositionals: true });
  } catch (err) {
    throw new StepUsageError(err instanceof Error ? err.message : String(err));
  }
}

export const roundOf = (args: string[]): NextArgs => {
  const { values, positionals } = flagsOf(args);
  if (!values.work) throw new StepUsageError("--work is needed");
  const until = Number(values["until-ms"]);
  return {
    work: values.work,
    project: values.project,
    clip: positionals[0],
    library: values.library,
    runId: values["run-id"],
    transcript: values.transcript,
    note: values.note,
    brand: values.brand,
    ...(until > 0 ? { untilMs: until } : {}),
    stay: values.stay === true,
  };
};
