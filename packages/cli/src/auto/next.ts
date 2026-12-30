// `auto next`: one round of a run in a sandbox with no network: the whole run() again over what was kept and
// what the server answered, ended when nothing can move without a new answer, saying what it waits on.
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AskError } from "./ask.js";
import { keepFramesIn, wordsIn } from "./clip.js";
import { brandIn } from "./brand.js";
import { brandNote } from "./brandFolder.js";
import { isObject, type JsonObject, objectOf } from "./json.js";
import { Mailbox, MailboxAsker } from "./mailbox.js";
import { refuseUnspoken } from "./read.js";
import { copyOver, copyOwn, ownOrMissing, workFolderIn, writeOver } from "./output.js";
import { Refused, refusalOf } from "./refused.js";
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
  stay?: boolean;
}

/** The first round: the run's work folder, its transcript, the page as it was before, and the person's note. */
async function begun(args: NextArgs, project: string, dir: string): Promise<void> {
  if (!args.clip || !args.library || !args.runId)
    throw new Refused("the first round of `auto next` needs the clip, --library and --run-id");
  await mkdir(dir, { recursive: true });
  // The input first, naming the project, and the state last: a setup cut short between them is provably Auto's.
  await writeOver(join(dir, INPUT), JSON.stringify({ note: noteOf(project, args), project }));
  await transcriptIn(project, dir, args.transcript);
  await copyOver(join(project, "index.html"), join(dir, BASE_PAGE));
  const work = await Work.create(
    dir,
    { project, library: resolve(args.library), clip: args.clip, run_id: args.runId },
    () => {},
  );
  await work.close();
}

// No transcript is a clip with no speech: the run goes on without words, as it cannot transcribe here.
const transcriptIn = (project: string, dir: string, given: string | undefined) =>
  given
    ? copyOver(resolve(project, given), join(dir, "transcript.json"))
    : writeOver(join(dir, "transcript.json"), '{"words":[]}');

/** What the person asked for, and the brand kit's lines when the project has a kit. */
function noteOf(project: string, args: NextArgs): string {
  const brand = args.brand ? brandNote(project, resolve(project, args.brand)) : null;
  return [args.note?.trim() ?? "", brand ?? ""].filter(Boolean).join("\n\n");
}

// Read can wait on a pick or fail on a picture. The previous plan and its outputs stay until read succeeds.
const READ_OUTPUT =
  /^(?:(?:asks|times|notes)\.jsonl|(?:brand|scene|plan-ask|pick-ask|picked)\.json|start\.md|clip\.jpg|scan|looks-picked-\d+\.jpg)$/;

async function reset(dir: string, stage: "read" | "plan"): Promise<void> {
  for (const name of await readdir(dir)) {
    if (keptAcrossRounds(name) || READ_OUTPUT.test(name) !== (stage === "read")) continue;
    await rm(join(dir, name), { recursive: true, force: true });
  }
}

export const keptAcrossRounds = (name: string): boolean => KEPT.test(name);

const P = String.raw`(?:p\d+|opening)`;
const N = String.raw`\d+(?:\.\d+)?`;
// Every name Auto writes at the top of a work folder; anything else is someone else's, and the folder is not Auto's.
const OWN = new RegExp(
  `^(?:${[
    READ_OUTPUT.source,
    String.raw`(?:chosen|here|plan|mended|parts|filled|layout|report|loops|looked|look|look-ask|review|captions|captions-shown|captions-review|faces|auto-plan)\.json`,
    String.raw`made|snapshots|shots|(?:layout|loop|look|review|caption)-shots`,
    String.raw`(?:auto-plan|fit|fit-ask)-\d+\.json|plan-\d+\.jpg|${P}(?:-look)?\.jpg`,
    String.raw`(?:book|layout|layout-ask|look|look-ask|again|again-ask)-${P}\.json|review-ask-\d+-${P}\.json`,
    String.raw`(?:edit-${P}\.html|passed-${P}\.json)|src-${P}\.mp4|cut-out-${P}|stand-in-${N}-${N}\.webm`,
  ].join("|")})$`,
);

/** A name Auto writes, or the temporary one a write cut short leaves beside it. */
const bareOf = (name: string): string =>
  name.replace(/^\.hf[0-9a-f]{12}\./, "").replace(/\.hf[0-9a-f]{6}\.tmp$/, "");
const STILL_PART = /^\.hf[0-9a-f]{12}\.\d+\.jpg$/;
const ownName = (name: string): boolean =>
  STILL_PART.test(name) || keptAcrossRounds(bareOf(name)) || OWN.test(bareOf(name));

const jsonIn = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

/** The run of a folder Auto made for this project: its input names the project, its state is Auto's, it holds
 * nothing else. Any other folder is refused before anything in it is touched. */
async function runIdIn(dir: string, project: string): Promise<string> {
  const input = jsonIn(join(dir, INPUT));
  const state = jsonIn(join(dir, "state.json"));
  const filled = (value: unknown, key: string) =>
    isObject(value) && typeof value[key] === "string" && value[key] !== "";
  if (
    !isObject(input) ||
    input.project !== project ||
    !["project", "library", "clip", "run_id"].every((key) => filled(state, key)) ||
    !(await readdir(dir)).every(ownName)
  )
    throw new Refused(
      `${dir} is not a folder Auto made for this project; give --work a new folder.`,
      "work_folder",
    );
  return String(objectOf(state).run_id);
}

const SETUP = new Set([INPUT, "transcript.json", BASE_PAGE]);

/** The first round, in a folder that is new, empty, or holds only what a first round cut short wrote for this
 * project; any other folder is refused untouched. */
async function begin(args: NextArgs, project: string, dir: string): Promise<void> {
  const had = existsSync(dir);
  const left = had ? await readdir(dir) : [];
  const input = jsonIn(join(dir, INPUT));
  const cutShort =
    isObject(input) &&
    input.project === project &&
    left.every(
      (name) => SETUP.has(name) || (name !== "state.json" && bareOf(name) === "state.json"),
    );
  if (left.length && !cutShort)
    throw new Refused(
      `${dir} holds files Auto did not make; give --work a new folder.`,
      "work_folder",
    );
  for (const name of left) await rm(join(dir, name), { recursive: true, force: true });
  await begun(args, project, dir).catch(async (err: unknown) => {
    if (!had) await rm(dir, { recursive: true, force: true });
    else
      for (const name of await readdir(dir))
        await rm(join(dir, name), { recursive: true, force: true });
    throw err;
  });
}

/** The round's end short of done: nothing can move without a new answer, unless it stays, or `untilMs` is over. */
function roundEnd(
  mailbox: Mailbox,
  args: NextArgs,
  line: (type: "waiting" | "continue") => Line,
): { ended: Promise<Line>; stop: () => void } {
  const until = Date.now() + (args.untilMs ?? Number.POSITIVE_INFINITY);
  let look: ReturnType<typeof setInterval> | undefined;
  const ended = new Promise<Line>((done) => {
    look = setInterval(() => {
      if (!args.stay && mailbox.stuck(QUIET_MS)) done(line("waiting"));
      else if (Date.now() >= until) done(line("continue"));
      else return;
      clearInterval(look);
    }, LOOK_EVERY_MS);
  });
  return { ended, stop: () => clearInterval(look) };
}

async function checkLibrary(work: Work, note: string, page: string): Promise<void> {
  const preset = work.preset;
  if (preset) work.presetText(preset);
  const styles = await work.styles();
  if (!styles.length && !preset && !brandIn(note).block)
    throw new Refused("The effects library has no styles in styles/styles.json.", "no_style");
  const clip = await work.clip(page);
  const speech = clip.sound && wordsIn(ownOrMissing(work.file("transcript.json"))).length > 0;
  await refuseUnspoken(work, speech);
  if (!work.graphicsFor(clip, speech).size)
    throw new Refused("No readable effects in this library fit the clip.");
}

function errorLine(err: unknown): Line {
  return {
    type: "error",
    code: err instanceof AskError ? err.code : err instanceof Refused ? "refused" : "runtime_error",
    message: (err instanceof Error ? err.message : String(err)).slice(0, 600),
    ...refusalOf(err),
  };
}

/** One round, told as events and ended with the line the server acts on; one that stays goes on as needs are answered. */
export async function nextRound(args: NextArgs, emit: (event: Event) => void): Promise<Line> {
  const project = resolve(args.project ?? ".");
  const dir = workFolderIn(project, resolve(project, args.work));
  if (existsSync(join(dir, "state.json"))) {
    const before = await runIdIn(dir, project);
    // A new run begins again. Checked, then removed, by path: one person or server runs it, so nothing swaps it.
    if (args.runId && before !== args.runId) await rm(dir, { recursive: true, force: true });
  }
  if (!existsSync(join(dir, "state.json"))) await begin(args, project, dir);
  const input = objectOf(JSON.parse(await readFile(join(dir, INPUT), "utf8")));
  const note = String(input.note ?? "");
  const library = args.library ? resolve(args.library) : undefined;
  const work = await Work.open(dir, () => {}, project, library);
  const page = await readFile(ownOrMissing(join(dir, BASE_PAGE)), "utf8");
  try {
    await checkLibrary(work, note, page);
  } catch (err) {
    return errorLine(err);
  }
  await reset(dir, "read");
  keepFramesIn(join(dir, FRAMES));
  const mailbox = new Mailbox(join(dir, MAILBOX), project, args.stay === true);
  let layers: Layers | null = null;
  let step: string | null = null;
  const told = (event: Event) => {
    if (event.type === "layers") layers = event;
    if (event.type === "step") step = event.step;
    emit(event);
  };
  const { ended, stop } = roundEnd(mailbox, args, (type) => ({
    type,
    needs: [...mailbox.waiting].map(([id, kind]) => ({ id, kind })),
    layers,
    step,
  }));
  let stopped = false;
  let resetting: Promise<void> | undefined;
  const beforePlan = async () => {
    if (stopped) throw new Refused("This round has ended.");
    resetting = copyOwn(join(dir, BASE_PAGE), join(project, "index.html")).then(() =>
      reset(dir, "plan"),
    );
    await resetting;
  };
  const ran = (async (): Promise<Line> => {
    const done = await run(work, new MailboxAsker(mailbox), told, {
      note,
      layoutCheck: true,
      beforePlan,
      mailbox,
    });
    const rendered = await mailbox.need("render", "final", { project: "." });
    const failed = isObject(rendered.error) ? objectOf(rendered.error) : null;
    return {
      ...(done as unknown as JsonObject),
      type: "done",
      render: failed ? { error: failed } : rendered,
    };
  })().catch(errorLine);
  try {
    const line = await Promise.race([ran, ended]);
    stopped = true;
    await resetting;
    return line;
  } catch (err) {
    return errorLine(err);
  } finally {
    stop();
    await work.close();
  }
}
