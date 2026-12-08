// `auto run`: the steps one after another in one process, the model calls made through the Auto service, every change to
// the timeline told as it happens. The steps are the same functions the offline commands run.
import { pictureFile, picturesAt, picturesIn, picturesMade, templatePictures } from "./pictures.js";
import { samplesKept } from "./signature.js";
import { defaultsOf } from "./defaults.js";
import { kitOf } from "./kit.js";
import { Refused } from "./refused.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { type Asker, AskError, asked } from "./ask.js";
import { Cutouts } from "./cutouts.js";
import {
  afterPick,
  byStart,
  CUTOUT_WAIT_MS,
  inTime,
  lateReason,
  openingIfSeen,
  withoutCutouts,
} from "./cutoutWait.js";
import type { Json } from "./json.js";
import { appliedAnswer, versionOf } from "./fitApply.js";
import { actionOf, answered, lastGate, type Looped, loopOn } from "./effectLoop.js";
import { captionsChosen } from "./captionsChosen.js";
import { askInSeries } from "./seriesFit.js";
import { retakesOf } from "./retake.js";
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
import { originKept } from "./passedPages.js";
import type { Work } from "./work.js";

const PASSED = "its fit passed on it";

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
// The service gives up on an ask at 110 s: waiting past that keeps an answer a slow model still gives.
const ASK_WITHIN_MS = { fit: 120_000, look: 120_000, other: 120_000 } as const;

export interface RunOptions {
  note?: string;
  /** After its first answer, each effect is looked at and edited again, at most four rounds or a minute. Default on. */
  look?: boolean;
  /** Code measures each effect on screen, for its loop and the one gate after it. Default on. */
  layoutCheck?: boolean;
  /** Cut-outs asked of the server that started the run, not made here. */
  mailbox?: Mailbox;
}

const NOT_WRITTEN = "its page could not be edited";
const RETAKE_WAVES = 2;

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
  const clip = await work.clip();
  const cutouts = new Cutouts(clip, work.dir, work.onStatus, options.mailbox ?? null);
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
    () => void openingIfSeen(cutouts, work.motion(), clip).catch(() => undefined),
  );

  work.words().catch(() => undefined);
  emit({ type: "step", step: "read", message: "Listening to what you say" });
  const { asks } = await (async () => {
    const read = await readStep(work, options.note ?? "", pick);
    emit({
      type: "step",
      step: "plan",
      message: "Choosing effects for what you say",
    });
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

    emit({
      type: "step",
      step: "place",
      message: "Adding effects and fixing each one",
    });
    await layers();
    const waits: Promise<void>[] = [];
    const cutoutLanded = new Map<string, Promise<void>>();
    const placedIn = (placing: Placing) => {
      for (const { id, reason } of placing.dropped) left.set(id, reason);
      tellLayers(placing.layers);
      for (const { id } of placing.cutouts) {
        const p = all.find((one) => one.id === id);
        if (!p) continue;
        const wait = inTime(cutouts.of(p), cutoutsBy)
          .then(async (file) => {
            if (file === null) return void noCutout.push({ id, reason: lateReason });
            const done = await cutoutStep(work, id, file);
            for (const one of done.dropped) left.set(one.id, one.reason);
            tellLayers(done.layers);
          })
          .catch((err: unknown) => {
            noCutout.push({
              id,
              reason: `its cut-out did not come: ${reasonOf(err)}`,
            });
          });
        cutoutLanded.set(id, wait);
        waits.push(wait);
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
    // fallow-ignore-next-line complexity
    const fitPart = async (file: Promise<string> | string, n: number) => {
      const k = n + 1;
      const own = all.find((one) => one.id === partRows[n]?.[0]?.id);
      try {
        const asking = await askInSeries(work, all, own, await file, finishedBy);
        const ask = await askIn(asking);
        if (!ask.parts.length) {
          placedIn(await placeStep(work, await write(`fit-${k}.json`, []), k, true));
          return;
        }
        let first = { action: "done", result: "" };
        const placing = await work.timed(`fit ${k}`, async () =>
          asked(
            asker,
            runId,
            work.dir,
            `fit ${k}`,
            ask,
            // fallow-ignore-next-line complexity
            async (asked, last) => {
              const { pictures, rest: given } = picturesIn(asked);
              let action = actionOf(given);
              const kit = Boolean(own && kitOf(work.state.library));
              if ("apply" in action && own && kit) {
                const named = new Set(Object.keys(pictures).map(pictureFile));
                const kept = samplesKept(
                  action.apply.params,
                  defaultsOf(own.effect.template),
                  await templatePictures(own.effect.folder),
                  (file) => named.has(file) || existsSync(join(picturesAt(work, own.id), file)),
                );
                if (kept && !last) throw new Refused(kept);
                if (kept) action = { skip: kept };
              }
              if ("apply" in action && own && kit && Object.keys(pictures).length)
                await picturesMade(work, own, pictures).catch((err: unknown) => {
                  action = {
                    skip: `its pictures could not be made: ${err instanceof Error ? err.message.slice(-200) : err}`,
                  };
                });
              const answer: Json =
                "skip" in action
                  ? "SKIP"
                  : "apply" in action
                    ? {
                        params: action.apply.params ?? {},
                        edits: action.apply.edits.map((one) => ({
                          old: one.old,
                          new: one.new,
                        })),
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
                      ? {
                          action: "you asked to look",
                          result: "placed as the file is",
                        }
                      : first;
              return out;
            },
            ASK_WITHIN_MS.fit,
          ),
        );
        placedIn(placing);
        if (first.action === "skip")
          for (const { id } of placing.dropped) left.set(id, `${PASSED}: ${first.result}`);
        const live = placing.placed[0]?.p;
        if (!looping || !live || first.action === "skip" || first.action === "done") return;
        await cutoutLanded.get(live.id);
        if (noCutout.some((one) => one.id === live.id) || left.has(live.id)) return;
        const started = await work.startedAt(`loop ${live.id}`);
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
            () => versionOf(work, live),
          ),
        );
        loops.push(looped);
        if (looped.ended === "skip")
          skipped.push({
            id: live.id,
            reason: `${PASSED}: ${looped.rounds.at(-1)?.result ?? ""}`,
          });
      } catch (err) {
        unlessFatal(err);
        const rows = JSON.parse(await readFile(work.file("parts.json"), "utf8")) as {
          id: string;
        }[][];
        for (const row of rows[n] ?? []) left.set(row.id, `${NOT_WRITTEN}: ${reasonOf(err)}`);
      } finally {
        finished.get(partRows[n]?.[0]?.id ?? "")?.();
      }
    };
    const retaken = new Set<string>();
    let retaking: Promise<unknown> = Promise.resolve();
    const gone = () =>
      [
        ...[...left].filter(
          ([, why]) => why === SKIPPED || why.startsWith(PASSED) || why.startsWith(NOT_WRITTEN),
        ),
        ...skipped.map((one) => [one.id, one.reason] as const),
      ]
        .map(([id]) => id)
        .filter((id) => !retaken.has(id));
    const fitThenRetake = async (
      file: Promise<string> | string,
      n: number,
      wave = 0,
    ): Promise<void> => {
      await fitPart(file, n);
      if (wave >= RETAKE_WAVES) return;
      const next = retaking.then(async () => {
        const ids = gone();
        for (const id of ids) retaken.add(id);
        if (!ids.length) return [];
        const out = new Set([...left.keys(), ...skipped.map((one) => one.id)]);
        return retakesOf(work, ids, out).catch(() => []);
      });
      retaking = next;
      const retakes = await next;
      await Promise.all(retakes.map(([k, f]) => fitThenRetake(f, k - 1, wave + 1)));
    };
    await Promise.all(asks.map((file, n) => fitThenRetake(file, n)));

    if (waits.length)
      emit({
        type: "step",
        step: "cutouts",
        message: "Waiting for the cut-outs from HeyGen",
      });
    await Promise.all(waits);
    const takenOut = [...left.values()].some(
      (reason) => reason === SKIPPED || reason.startsWith(PASSED) || reason.startsWith(NOT_WRITTEN),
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
      await work
        .timed("gate", () => originKept(work, () => lastGate(work)))
        .catch(async (err: unknown) => {
          unlessFatal(err);
          await work.noted({ job: "no gate", fault: reasonOf(err) });
          await work.write(LAYOUT_FILE, {
            ...keptLayout(work),
            not_checked: reasonOf(err),
          });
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
