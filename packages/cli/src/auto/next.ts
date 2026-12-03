// `auto next`: one round of a run in a sandbox with no network (Cut Room). Every round runs the whole of run() from the
// start over what the rounds before kept, with the model calls and cut-outs the server answered in the mailbox; it ends
// when nothing more can move without a new answer, saying what it waits on. The last round ends with the run's done.
import { copyFile, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AskError } from "./ask.js";
import { keepFramesIn } from "./clip.js";
import { brandNote } from "./brandFolder.js";
import { isObject, type JsonObject, objectOf } from "./json.js";
import { Mailbox, MailboxAsker } from "./mailbox.js";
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
// What a round keeps of the rounds before: the run's inputs and what was made from the clip alone. Everything else is
// made again from the answers, so the last round is a whole run, as Desktop's is.
const KEPT =
  /^(state\.json|transcript\.json|next\.json|base-index\.html|mailbox|motion\.json|hands-[\d.]+-[\d.]+\.json|small\.mp4|cuts\.json|cutout-.+\.webm|cut-[\d.]+-[\d.]+\.mp4|frames)$/;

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

/** Whether a round keeps this file of the work folder from the rounds before. */
export const keptAcrossRounds = (name: string): boolean => KEPT.test(name);

/** The run the work folder is for, or null when it has none or it cannot be read. */
function runIdIn(dir: string): string | null {
  try {
    const state: unknown = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    return isObject(state) && typeof state.run_id === "string" ? state.run_id : null;
  } catch {
    return null;
  }
}

/** One round, told as events and ended with the line the server acts on. */
export async function nextRound(args: NextArgs, emit: (event: Event) => void): Promise<Line> {
  const project = resolve(args.project ?? ".");
  const dir = resolve(project, args.work);
  // A new run on a project an earlier run left its folder in begins again: none of that run's answers are this one's.
  if (args.runId && runIdIn(dir) !== args.runId) await rm(dir, { recursive: true, force: true });
  // A first round that fails leaves no folder behind, so the next one begins again rather than half begun.
  if (!existsSync(join(dir, "state.json")))
    await begun(args, project, dir).catch(async (err: unknown) => {
      await rm(dir, { recursive: true, force: true });
      throw err;
    });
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
      look: false,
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
