import { type ArgsDef, type CommandDef, parseArgs } from "citty";
import { describe, expect, it } from "vitest";
import { assertKnownFlags, guardSwallowedFlagValues } from "../../utils/reject-unknown-flags.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Work } from "../../auto/work.js";
import cutoutCommand from "./cutout.js";
import faultsCommand from "./faults.js";
import finishCommand from "./finish.js";
import lookCommand from "./look.js";
import nextCommand from "./next.js";
import partsCommand from "./parts.js";
import placeCommand from "./place.js";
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
  ["auto read", readCommand, []],
  ["auto run", runCommand, []],
  ["auto next", nextCommand, ["--work", "w"]],
])("%s --note=<text>", (path, command, needed) => {
  const cmd = command as unknown as CommandDef<ArgsDef>;
  it.each(NOTES)("takes %j whole as the note", (note) => {
    const raw = ["clip.mp4", "--library", "lib", ...needed, `--note=${note}`];
    expect(() => assertKnownFlags(cmd, raw, path)).not.toThrow();
    expect(guardSwallowedFlagValues(cmd, path, raw).rawArgs).toEqual(raw);
    const args = parseArgs(raw, cmd.args as ArgsDef);
    expect(args.note).toBe(note);
    expect(args.json).not.toBe(true);
  });
});

describe("every step after read takes --project <dir>", () => {
  it.each([
    ["parts", partsCommand, ["--plan", "plan.json"]],
    ["place", placeCommand, ["--fit", "fit-1.json"]],
    ["cutout", cutoutCommand, ["--id", "e1", "--file", "e1.webm"]],
    ["look", lookCommand, []],
    ["faults", faultsCommand, []],
    ["finish", finishCommand, []],
    ["next", nextCommand, []],
  ])("auto %s", (path, command, needed) => {
    const cmd = command as unknown as CommandDef<ArgsDef>;
    const raw = ["--work", "w", "--project", "/films/one", ...needed];
    expect(() => assertKnownFlags(cmd, raw, `auto ${path}`)).not.toThrow();
    expect(parseArgs(raw, cmd.args as ArgsDef).project).toBe("/films/one");
  });

  it("opens the work folder on the project given, over the one it was read in", async () => {
    const project = mkdtempSync(join(tmpdir(), "hf-auto-"));
    const dir = join(project, ".hyperframes", "auto");
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(
        join(dir, "state.json"),
        JSON.stringify({ project: "/was", library: "/lib", clip: "c.mp4", run_id: "r" }),
      );
      const opened = await Work.open(dir, undefined, project, "/lib");
      expect(opened.state.project).toBe(project);
      expect(opened.state.library).toBe(resolve("/lib"));
      // Without --project the folder is checked against the current folder, which does not hold it.
      await expect(Work.open(dir)).rejects.toThrow(/is outside the project/);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});
