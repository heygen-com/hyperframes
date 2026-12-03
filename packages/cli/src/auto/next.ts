// `auto next`: one round of a run in a sandbox with no network: the whole run() again over what was kept and
// what the server answered, ended when nothing can move without a new answer, saying what it waits on.
import { copyFile, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AskError } from "./ask.js";
import { keepFramesIn } from "./clip.js";
import { brandNote } from "./brandFolder.js";
import { isObject, type JsonObject, objectOf } from "./json.js";
import { Mailbox, MailboxAsker } from "./mailbox.js";
import { workFolderIn } from "./output.js";
import { Refused } from "./refused.js";
import { type Event, run } from "./run.js";
import { Work } from "./work.js";
import type { Layers } from "./steps.js";

const MAILBOX = "mailbox";
const FRAMES = "frames";
const INPUT = "next.json";
const BASE_PAGE = "base-index.html";
const QUIET_MS = 1_500;
const LOOK_EVERY_MS = 100;
// What a round keeps of the rounds before: the run's inputs and what the clip alone made; the rest is made again.
const KEPT =
  /^(state\.json|transcript\.json|next\.json|base-index\.html|mailbox|motion\.json|hands-[\d.]+-[\d.]+\.json|small\.mp4|cuts\.json|cutout-.+\.webm|cut-[\d.]+-[\d.]+\.mp4|frames|clocks)$/;

export type Line =
  | {
      type: "waiting" | "continue";
      needs: { id: string; kind: string }[];
      layers: Layers | null;
      step: string | null;
    }
  | ({ type: "done" } & JsonObject)
  | { type: "error"; code: string; message: string };

export interface NextArgs {
  work: string;
  project?: string;
  clip?: string;
  library?: string;
  runId?: string;
  transcript?: string;
  note?: string;
  brand?: string;
  untilMs?: number;
}

/** The first round: the run's work folder, its transcript, the page as it was before, and the person's note. */
async function begun(args: NextArgs, project: string, dir: string): Promise<void> {
  if (!args.clip || !args.library || !args.runId)
    throw new Refused("the first round of `auto next` needs the clip, --library and --run-id");
  const work = await Work.create(
    dir,
    { project, library: resolve(args.library), clip: args.clip, run_id: args.runId },
    () => {},
  );
  await work.close();
  await transcriptIn(project, dir, args.transcript);
  await copyFile(join(project, "index.html"), join(dir, BASE_PAGE));
  await writeFile(join(dir, INPUT), JSON.stringify({ note: noteOf(project, args) }));
}

// No transcript is a clip with no speech: the run goes on without words, as it cannot transcribe here.
const transcriptIn = (project: string, dir: string, given: string | undefined) =>
  given
    ? copyFile(resolve(project, given), join(dir, "transcript.json"))
    : writeFile(join(dir, "transcript.json"), '{"words":[]}');

/** What the person asked for, and the brand kit's lines when the project has a kit. */
function noteOf(project: string, args: NextArgs): string {
  const brand = args.brand ? brandNote(project, resolve(project, args.brand)) : null;
  return [args.note?.trim() ?? "", brand ?? ""].filter(Boolean).join("\n\n");
}

/** The folder as the first round left it, with what the server answered since. */
async function reset(project: string, dir: string): Promise<void> {
  await copyFile(join(dir, BASE_PAGE), join(project, "index.html"));
  for (const name of await readdir(dir))
    if (!keptAcrossRounds(name)) await rm(join(dir, name), { recursive: true, force: true });
}

export const keptAcrossRounds = (name: string): boolean => KEPT.test(name);

/** The run the work folder is for; null when it has no state. A state with no run is not Auto's folder. */
function runIdIn(dir: string): string | null {
  if (!existsSync(join(dir, "state.json"))) return null;
  const state = stateIn(dir);
  if (!isObject(state) || typeof state.run_id !== "string" || !state.run_id)
    throw new Refused(`${dir} is not an Auto work folder: its state.json is not one Auto wrote.`);
  return state.run_id;
}

function stateIn(dir: string): unknown {
  try {
    return JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  } catch {
    return null;
  }
}

/** The first round, in a folder that is new or empty; on failure only what it made is taken away. */
async function begin(args: NextArgs, project: string, dir: string): Promise<void> {
  const had = existsSync(dir);
  if (had && (await readdir(dir)).length > 0)
    throw new Refused(`${dir} holds files Auto did not make; give --work a new folder.`);
  await begun(args, project, dir).catch(async (err: unknown) => {
    if (!had) await rm(dir, { recursive: true, force: true });
    else
      for (const name of await readdir(dir))
        await rm(join(dir, name), { recursive: true, force: true });
    throw err;
  });
}

/** One round, told as events and ended with the line the server acts on. */
export async function nextRound(args: NextArgs, emit: (event: Event) => void): Promise<Line> {
  const project = resolve(args.project ?? ".");
  const dir = workFolderIn(project, resolve(project, args.work));
  // A new run where an earlier run left its folder begins again: none of that run's answers are this one's.
  const before = runIdIn(dir);
  // Checked by path, then removed by path: a run is one person's or one server's, so nothing swaps it in between.
  if (args.runId && before !== null && before !== args.runId)
    await rm(dir, { recursive: true, force: true });
  if (!existsSync(join(dir, "state.json"))) await begin(args, project, dir);
  await reset(project, dir);
  const input = objectOf(JSON.parse(await readFile(join(dir, INPUT), "utf8")));
  keepFramesIn(join(dir, FRAMES));
  const mailbox = new Mailbox(join(dir, MAILBOX), project);
  const work = await Work.open(dir, () => {}, project);
  let layers: Layers | null = null;
  let step: string | null = null;
  const told = (event: Event) => {
    if (event.type === "layers") layers = event;
    if (event.type === "step") step = event.step;
    emit(event);
  };
  const until = Date.now() + (args.untilMs ?? Number.POSITIVE_INFINITY);
  const needs = () => [...mailbox.waiting].map(([id, kind]) => ({ id, kind }));
  const ended = new Promise<Line>((done) => {
    const look = setInterval(() => {
      if (mailbox.stuck(QUIET_MS)) done({ type: "waiting", needs: needs(), layers, step });
      else if (Date.now() >= until) done({ type: "continue", needs: needs(), layers, step });
      else return;
      clearInterval(look);
    }, LOOK_EVERY_MS);
  });
  const ran = (async (): Promise<Line> => {
    const done = await run(work, new MailboxAsker(mailbox), told, {
      note: String(input.note ?? ""),
      layoutCheck: true,
      mailbox,
    });
    const rendered = await mailbox.need("render", "final", { project: "." });
    const failed = isObject(rendered.error) ? objectOf(rendered.error) : null;
    return {
      ...(done as unknown as JsonObject),
      type: "done",
      render: failed ? { error: failed } : rendered,
    };
  })().catch(
    (err: unknown): Line => ({
      type: "error",
      code:
        err instanceof AskError ? err.code : err instanceof Refused ? "refused" : "runtime_error",
      message: (err instanceof Error ? err.message : String(err)).slice(0, 600),
    }),
  );
  try {
    return await Promise.race([ran, ended]);
  } finally {
    await work.close();
  }
}
