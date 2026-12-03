// `auto run`: the steps one after another in one process, the model calls made through the Auto service, every change to
// the timeline told as it happens. The steps are the same functions the offline commands run.
import { readFile } from "node:fs/promises";
import { type Asker, AskError, asked } from "./ask.js";
import { Cutouts } from "./cutouts.js";
import {
  afterPick,
  byStart,
  CUTOUT_WAIT_MS,
  inTime,
  lateReason,
  withoutCutouts,
} from "./cutoutWait.js";
import type { Json } from "./json.js";
import { appliedAnswer } from "./fitApply.js";
import { actionOf, answered, lastGate, type Looped, loopOn } from "./effectLoop.js";
import { captionsChosen } from "./captionsChosen.js";
import { inSeries, leadPage, seriesAsked, seriesNote } from "./seriesFit.js";
import { keptLayout, LAYOUT_FILE } from "./layoutKept.js";
import { type Done, finishStep } from "./look.js";
import { SKIPPED } from "./editFit.js";
import type { Mailbox } from "./mailbox.js";
import { cutOutOf } from "./plan.js";
import { momentsOf, PICKED_FILE, pickedOf } from "./pick.js";
import { type Ask, type Pick, readStep } from "./read.js";
import {
  cutoutStep,
  bookOf,
  type Layers,
  layersOf,
  layHere,
  partsBegun,
  type Placing,
  placeStep,
  planned,
} from "./steps.js";
import type { Work } from "./work.js";

export type Event =
  | {
      type: "step";
      step: "read" | "plan" | "place" | "cutouts" | "layout" | "look";
      message: string;
    }
  | Layers
  | Done
  | { type: "beat"; seconds: number };

const BEAT_MS = 10_000;
// An ask not answered by then costs only its own effects; the plan is waited for. A fit or a look sends a whole page
// (and a look its frames), so it is given longer, inside the service's own limit for one ask.
const ASK_WITHIN_MS = { fit: 90_000, look: 90_000, other: 50_000 } as const;

export interface RunOptions {
  note?: string;
  /** After its first edit, each effect's loop goes on: it is looked at as it plays and the model edits it again, at most
   * four rounds or a minute. Default on; off, the first answer is the effect. */
  look?: boolean;
  /** Code measures each effect on screen: what the loop is shown, and the one gate after it (past the frame or over
   * more than half the head comes off). Default on. */
  layoutCheck?: boolean;
  /** Cut-outs asked of the server that started the run, not made here. */
  mailbox?: Mailbox;
}

const NOT_WRITTEN = "its page could not be edited";

const askIn = async (file: string): Promise<Ask> => JSON.parse(await readFile(file, "utf8"));
const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 400);

export async function run(
  work: Work,
  asker: Asker,
  emit: (event: Event) => void,
  options: RunOptions = {},
): Promise<Done> {
  const from = Date.now();
  const beat = setInterval(
    () => emit({ type: "beat", seconds: Math.round((Date.now() - from) / 1000) }),
    BEAT_MS,
  );
  beat.unref();
  try {
    return await runSteps(work, asker, emit, options);
  } finally {
    clearInterval(beat);
  }
}

// fallow-ignore-next-line complexity
async function runSteps(
  work: Work,
  asker: Asker,
  emit: (event: Event) => void,
  options: RunOptions,
): Promise<Done> {
  const runId = work.state.run_id;
  const left = new Map<string, string>();
  // Told once per change: the same timeline twice is not news.
  let told = "";
  const tellLayers = (layers: Layers) => {
    const text = JSON.stringify(layers);
    if (text !== told) emit(layers);
    told = text;
  };
  const layers = async () => tellLayers(layersOf(await layHere(work)));
  // A failure the person must act on (no credits, no login) stops the run; any other leaves the one effect out.
  const unlessFatal = (err: unknown) => {
    if (err instanceof AskError) throw err;
  };
  const write = async (name: string, given: Json) => {
    await work.write(name, given);
    return work.file(name);
  };
  const cutouts = new Cutouts(await work.clip(), work.dir, work.onStatus, options.mailbox ?? null);
  const pick: Pick = afterPick(
    (ask, every) =>
      asked(
        asker,
        runId,
        work.dir,
        "pick",
        ask,
        async (given) => {
          await work.write(PICKED_FILE, JSON.stringify(momentsOf(given, every)));
          return pickedOf(given, every);
        },
        ASK_WITHIN_MS.other,
      ),
    () => void cutouts.opening().catch(() => undefined),
  );

  work.words().catch(() => undefined);
  emit({ type: "step", step: "read", message: "Listening to what you say" });
  // The opening's cut-out may be going already: a run that stops before the plan spends nothing further on it.
  const { asks } = await (async () => {
    const read = await readStep(work, options.note ?? "", pick);
    emit({ type: "step", step: "plan", message: "Choosing effects for what you say" });
    const begun = await work.timed("write plan", async () =>
      asked(asker, runId, work.dir, "plan", await askIn(read.ask), async (given, last) =>
        partsBegun(work, await write("plan.json", given), last),
      ),
    );
    return { asks: begun.asks };
  })().catch((err: unknown) => {
    cutouts.stop();
    throw err;
  });
  const all = await planned(work);
  const looping = options.look !== false && options.layoutCheck !== false;
  const loops: Looped[] = [];
  const skipped: { id: string; reason: string }[] = [];
  const cutoutsBy = Date.now() + CUTOUT_WAIT_MS;
  const noCutout: { id: string; reason: string }[] = [];
  try {
    // The cut-outs go first: they take longest, and the values are written while they are made.
    for (const p of byStart(cutOutOf(all))) cutouts.of(p).catch(() => undefined);

    emit({ type: "step", step: "place", message: "Adding effects and fixing each one" });
    await layers();
    const waits: Promise<void>[] = [];
    const placedIn = (placing: Placing) => {
      for (const { id, reason } of placing.dropped) left.set(id, reason);
      tellLayers(placing.layers);
      for (const { id } of placing.cutouts) {
        const p = all.find((one) => one.id === id);
        if (!p) continue;
        waits.push(
          inTime(cutouts.of(p), cutoutsBy)
            .then(async (file) => {
              if (file === null) return void noCutout.push({ id, reason: lateReason });
              const done = await cutoutStep(work, id, file);
              for (const one of done.dropped) left.set(one.id, one.reason);
              tellLayers(done.layers);
            })
            .catch((err: unknown) => {
              noCutout.push({ id, reason: `its cut-out did not come: ${reasonOf(err)}` });
            }),
        );
      }
    };
    // An item of a series after its first is asked once the first is finished, to match it.
    const partRows = JSON.parse(await readFile(work.file("parts.json"), "utf8")) as {
      id: string;
    }[][];
    const finished = new Map<string, () => void>();
    const finishedBy = new Map(
      partRows.map((rows) => {
        const id = rows[0]?.id ?? "";
        return [id, new Promise<void>((done) => finished.set(id, done))] as const;
      }),
    );
    await Promise.all(
      asks.map(async (file, n) => {
        const k = n + 1;
        const own = all.find((one) => one.id === partRows[n]?.[0]?.id);
        try {
          const place = own ? inSeries(all, own) : null;
          let asking = await file;
          if (own && place && place.lead.id !== own.id) {
            await finishedBy.get(place.lead.id);
            const note = seriesNote(own, place, await leadPage(work, place.lead));
            asking = await seriesAsked(work, own, asking, note);
          }
          const ask = await askIn(asking);
          if (!ask.parts.length) {
            placedIn(await placeStep(work, await write(`fit-${k}.json`, []), k, true));
            return;
          }
          // Round 1 of the effect's loop: its answer is made and the effect placed, as the step commands do.
          let first = { action: "done", result: "" };
          const placing = await work.timed(`fit ${k}`, async () =>
            asked(
              asker,
              runId,
              work.dir,
              `fit ${k}`,
              ask,
              async (given, last) => {
                const action = actionOf(given);
                const answer: Json =
                  "skip" in action
                    ? "SKIP"
                    : "apply" in action
                      ? {
                          params: action.apply.params ?? {},
                          edits: action.apply.edits.map((one) => ({ old: one.old, new: one.new })),
                        }
                      : [];
                const out = await placeStep(work, await write(`fit-${k}.json`, answer), k, last);
                const id = out.placed[0]?.p.id;
                const set = action.captions && !("skip" in action) ? action.captions : null;
                if (id && set && (await captionsChosen(work, id, set))) await layHere(work);
                first =
                  "skip" in action
                    ? { action: "skip", result: action.skip }
                    : "apply" in action
                      ? { action: answered(action.apply), result: "made" }
                      : "look" in action
                        ? { action: "you asked to look", result: "placed as the file is" }
                        : first;
                return out;
              },
              ASK_WITHIN_MS.fit,
            ),
          );
          placedIn(placing);
          // The loop's minute starts once its first answer is on screen: the first ask is not counted in it.
          const started = await work.startedAt(`loop ${placing.placed[0]?.p.id ?? k}`);
          const live = placing.placed[0]?.p;
          if (!looping || !live || first.action === "skip" || first.action === "done") return;
          const book = await bookOf(work, live);
          const looped = await work.timed(`loop ${live.id}`, () =>
            loopOn(
              work,
              live,
              book,
              (one, within) =>
                asked(
                  asker,
                  runId,
                  work.dir,
                  `loop ${live.id}`,
                  one,
                  async (given) => actionOf(given),
                  within,
                ),
              (answer) => appliedAnswer(work, live, answer),
              first,
              started,
              true,
            ),
          );
          loops.push(looped);
          if (looped.ended === "skip") skipped.push({ id: live.id, reason: SKIPPED });
        } catch (err) {
          unlessFatal(err);
          const rows = JSON.parse(await readFile(work.file("parts.json"), "utf8")) as {
            id: string;
          }[][];
          for (const row of rows[n] ?? []) left.set(row.id, `${NOT_WRITTEN}: ${reasonOf(err)}`);
        } finally {
          finished.get(partRows[n]?.[0]?.id ?? "")?.();
        }
      }),
    );

    if (waits.length)
      emit({ type: "step", step: "cutouts", message: "Waiting for the cut-outs from HeyGen" });
    await Promise.all(waits);
    // An effect passed on, or whose page could not be edited, leaves its seconds to be filled once every part is placed.
    const takenOut = [...left.values()].some(
      (reason) => reason === SKIPPED || reason.startsWith(NOT_WRITTEN),
    );
    for (const { id, reason } of skipped) left.set(id, reason);
    if (noCutout.length || takenOut || skipped.length) {
      for (const { id, reason } of noCutout) left.set(id, reason);
      tellLayers(await withoutCutouts(work, [...noCutout, ...skipped]));
    }
    await work.write("loops.json", JSON.stringify(loops));

    if (options.layoutCheck !== false) {
      emit({
        type: "step",
        step: "layout",
        message: "Final check: nothing off the frame or over the face",
      });
      // The one gate after the loops: past the frame, or over more than half the head, comes off and is filled.
      await work
        .timed("gate", () => lastGate(work))
        .catch(async (err: unknown) => {
          unlessFatal(err);
          await work.noted({ job: "no gate", fault: reasonOf(err) });
          await work.write(LAYOUT_FILE, { ...keptLayout(work), not_checked: reasonOf(err) });
        });
      await layers();
    }

    const done = await finishStep(
      work,
      [...left].map(([id, reason]) => ({ id, reason })),
    );
    await layers();
    emit(done);
    return done;
  } finally {
    cutouts.stop();
  }
}
