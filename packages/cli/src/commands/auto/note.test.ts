import { type ArgsDef, type CommandDef, parseArgs } from "citty";
import { describe, expect, it } from "vitest";
import { assertKnownFlags, guardSwallowedFlagValues } from "../../utils/reject-unknown-flags.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onLocalDisk, verifiesOutsideFolders } from "../../auto/output.js";
import { Work } from "../../auto/work.js";
import cutoutCommand from "./cutout.js";
import faultsCommand from "./faults.js";
import finishCommand from "./finish.js";
import lookCommand from "./look.js";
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

describe("every step after read takes --project <dir>", () => {
  it.each([
    ["parts", partsCommand, ["--plan", "plan.json"]],
    ["place", placeCommand, ["--fit", "fit-1.json"]],
    ["cutout", cutoutCommand, ["--id", "e1", "--file", "e1.webm"]],
    ["look", lookCommand, []],
    ["faults", faultsCommand, []],
    ["finish", finishCommand, []],
  ])("auto %s", (path, command, needed) => {
    const cmd = command as unknown as CommandDef<ArgsDef>;
    const raw = ["--work", "w", "--project", "/films/one", ...needed];
    expect(() => assertKnownFlags(cmd, raw, `auto ${path}`)).not.toThrow();
    expect(parseArgs(raw, cmd.args as ArgsDef).project).toBe("/films/one");
  });

  it("opens the work folder on the project given, over the one it was read in", async () => {
    const temp = process.env.TMPDIR;
    const privateTemp = mkdtempSync(join(tmpdir(), "hf-private-"));
    process.env.TMPDIR = privateTemp;
    const dir = mkdtempSync(join(privateTemp, "hf-auto-"));
    try {
      writeFileSync(
        join(dir, "state.json"),
        JSON.stringify({ project: "/was", library: "/lib", clip: "c.mp4", run_id: "r" }),
      );
      expect((await Work.open(dir, undefined, privateTemp)).state.project).toBe(privateTemp);
      // Where no folder outside the project can be verified, one there needs --project.
      if (!verifiesOutsideFolders() || !onLocalDisk(privateTemp))
        await expect(Work.open(dir)).rejects.toThrow(/is outside the project/);
      else expect((await Work.open(dir)).state.project).toBe("/was");
    } finally {
      rmSync(privateTemp, { recursive: true, force: true });
      if (temp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = temp;
    }
  });
});
