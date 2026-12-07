import { type ArgsDef, type CommandDef, parseArgs } from "citty";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import transcribeCommand from "../commands/transcribe.js";
import { assertKnownFlags } from "../utils/reject-unknown-flags.js";
import { useCli } from "./cutouts.js";
import { transcribe } from "./work.js";

const made: string[] = [];
afterEach(() => made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

it("runs the CLI's own transcribe on HeyGen's speech model, writing into the folder it was given", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hf-auto-transcribe-")));
  made.push(root);
  const project = join(root, "project");
  const into = join(root, "work", "transcribed");
  mkdirSync(project);
  mkdirSync(into, { recursive: true });
  const seen = join(root, "seen.json");
  const child = join(root, "child.mjs");
  writeFileSync(
    child,
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));`,
  );
  useCli(() => [process.execPath, [child]]);
  const clip = join(project, "uploads", "clip.mp4");

  await transcribe(project, clip, into);

  const { argv, cwd } = JSON.parse(readFileSync(seen, "utf8")) as { argv: string[]; cwd: string };
  expect(argv[0]).toBe("transcribe");
  const command = transcribeCommand as unknown as CommandDef<ArgsDef>;
  const raw = argv.slice(1);
  expect(() => assertKnownFlags(command, raw, "transcribe")).not.toThrow();
  const args = parseArgs(raw, command.args as ArgsDef);
  expect(args.input).toBe(clip);
  expect(args.dir).toBe(into);
  expect(args.engine).toBe("heygen");
  expect(cwd).toBe(project);
});
