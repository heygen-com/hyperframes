import { type ArgsDef, type CommandDef, parseArgs } from "citty";
import { describe, expect, it } from "vitest";
import { assertKnownFlags, guardSwallowedFlagValues } from "../../utils/reject-unknown-flags.js";
import readCommand from "./read.js";
import runCommand from "./run.js";

const NOTES = [
  "-make it punchy",
  "--json",
  "two words, then more",
  "line one\nline two",
  "--no-look",
];

describe.each([
  ["auto read", readCommand],
  ["auto run", runCommand],
])("%s --note=<text>", (path, command) => {
  const cmd = command as unknown as CommandDef<ArgsDef>;
  it.each(NOTES)("takes %j whole as the note", (note) => {
    const raw = ["clip.mp4", "--library", "lib", `--note=${note}`];
    expect(() => assertKnownFlags(cmd, raw, path)).not.toThrow();
    expect(guardSwallowedFlagValues(cmd, path, raw).rawArgs).toEqual(raw);
    const args = parseArgs(raw, cmd.args as ArgsDef);
    expect(args.note).toBe(note);
    expect(args.json).not.toBe(true);
  });
});
