export type MutationVerb = "move" | "trim" | "split" | "delete" | "set" | "duplicate";

export const FIELDS_READ_BY_VERB: Record<MutationVerb, readonly string[]> = {
  move: ["time", "overwrite"],
  trim: ["start", "end", "duration", "overwrite"],
  split: ["time"],
  delete: ["start", "end"],
  set: ["volume", "rate", "track"],
  duplicate: ["at"],
};
