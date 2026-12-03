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
import { browserFor } from "./layoutCheck.js";
import { LayoutWatch } from "./layoutWatch.js";
import { keptLayout, LAYOUT_FILE } from "./layoutKept.js";
import { type Done, finishStep } from "./look.js";
import { lookAnswerOf, lookFixStep, lookStep } from "./lookRound.js";
import { SKIPPED } from "./editFit.js";
import { cutOutOf } from "./plan.js";
import { pickedOf } from "./pick.js";
import { type Ask, type Pick, readStep } from "./read.js";
import {
  cutoutStep,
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
  /** Look once at every fitted effect as the film shows it, and let the model put right what is wrong: the one fix
   * round after the fit. Default on; off, the fit is asked again for what the layout check finds. */
  look?: boolean;
  /** Check each effect's layout once it is in, and put right text out of the frame or under the captions. Default on. */
  layoutCheck?: boolean;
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
  const fitAgain = async (
    label: string,
    file: string,
    one: { id: string; part: number; ask: string },
  ) =>
    asked(
      asker,
      runId,
      work.dir,
      label,
      await askIn(one.ask),
      async (given, end) => placeStep(work, await write(file, given), one.part, end, one.id),
      ASK_WITHIN_MS.fit,
    );
  const cutouts = new Cutouts(await work.clip(), work.dir, work.onStatus);
  const pick: Pick = afterPick(
    (ask, every) =>
      asked(
        asker,
        runId,
        work.dir,
        "pick",
        ask,
        async (given) => pickedOf(given, every),
        ASK_WITHIN_MS.other,
      ),
    () => void cutouts.opening().catch(() => undefined),
  );

  work.words().catch(() => undefined);
  emit({ type: "step", step: "read", message: "Reading what you say and choosing effects" });
  // The opening's cut-out may be going already: a run that stops before the plan spends nothing further on it.
  const { asks, launching } = await (async () => {
    const read = await readStep(work, options.note ?? "", pick);
    const browser =
      options.layoutCheck === false ? null : browserFor(work.state.project).catch(() => undefined);
    emit({ type: "step", step: "plan", message: "Choosing effects for what you say" });
    const begun = await work.timed("write plan", async () =>
      asked(asker, runId, work.dir, "plan", await askIn(read.ask), async (given) =>
        partsBegun(work, await write("plan.json", given)),
      ),
    );
    return { asks: begun.asks, launching: browser };
  })().catch((err: unknown) => {
    cutouts.stop();
    throw err;
  });
  const all = await planned(work);
  const look = options.look !== false;
  const watch = launching
    ? new LayoutWatch(
        work,
        look
          ? null
          : async ({ id, part, ask }) => {
              await fitAgain(`fit ${part} layout`, `layout-${id}.json`, { id, part, ask });
              return true;
            },
        await launching,
      )
    : null;
  const cutoutsBy = Date.now() + CUTOUT_WAIT_MS;
  const noCutout: { id: string; reason: string }[] = [];
  try {
    // The cut-outs go first: they take longest, and the values are written while they are made.
    for (const p of byStart(cutOutOf(all))) cutouts.of(p).catch(() => undefined);

    emit({ type: "step", step: "place", message: "Adding captions and the first effects" });
    await layers();
    const waits: Promise<void>[] = [];
    const placedIn = (placing: Placing) => {
      for (const { id, reason } of placing.dropped) left.set(id, reason);
      tellLayers(placing.layers);
      watch?.look(
        placing.placed
          .map((one) => one.p.id)
          .filter((id) => !placing.cutouts.some((cut) => cut.id === id)),
      );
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
              watch?.look(done.placed.map((one) => one.p.id));
            })
            .catch((err: unknown) => {
              noCutout.push({ id, reason: `its cut-out did not come: ${reasonOf(err)}` });
            }),
        );
      }
    };
    await Promise.all(
      asks.map(async (file, n) => {
        const k = n + 1;
        try {
          const ask = await askIn(await file);
          const placing = await work.timed(`fit ${k}`, async () =>
            ask.parts.length
              ? asked(
                  asker,
                  runId,
                  work.dir,
                  `fit ${k}`,
                  ask,
                  async (given, last) =>
                    placeStep(work, await write(`fit-${k}.json`, given), k, last),
                  ASK_WITHIN_MS.fit,
                )
              : placeStep(work, await write(`fit-${k}.json`, []), k, true),
          );
          placedIn(placing);
        } catch (err) {
          unlessFatal(err);
          const rows = JSON.parse(await readFile(work.file("parts.json"), "utf8")) as {
            id: string;
          }[][];
          for (const row of rows[n] ?? []) left.set(row.id, `${NOT_WRITTEN}: ${reasonOf(err)}`);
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
    if (noCutout.length || takenOut) {
      for (const { id, reason } of noCutout) left.set(id, reason);
      tellLayers(await withoutCutouts(work, noCutout));
    }

    if (watch) {
      emit({ type: "step", step: "layout", message: "Checking each effect's layout" });
      await work
        .timed("layout", () => watch.done())
        .catch(async (err: unknown) => {
          unlessFatal(err);
          await work.noted({ job: "no layout check", fault: reasonOf(err) });
          await work.write(LAYOUT_FILE, { ...keptLayout(work), not_checked: reasonOf(err) });
        });
    }

    if (look) {
      emit({ type: "step", step: "look", message: "Looking at each effect as it will play" });
      // Every fitted effect looked at once, all at the same time; the answers made, checked once more, and what is still
      // wrong taken off. A look that fails leaves the effects as they are, and what the layout check found decides.
      const answers: Record<string, Json> = {};
      const looking = await work
        .timed("look", () => lookStep(work))
        .catch(async (err: unknown) => {
          await work.noted({ job: "no look", fault: reasonOf(err) });
          return null;
        });
      await Promise.all(
        (looking?.asks ?? []).map(async (one) => {
          await work
            .timed(`look ${one.id}`, async () =>
              asked(
                asker,
                runId,
                work.dir,
                `look ${one.id}`,
                await askIn(one.ask),
                async (given) => {
                  lookAnswerOf(given);
                  answers[one.id] = given;
                },
                ASK_WITHIN_MS.look,
              ),
            )
            .catch(unlessFatal);
        }),
      );
      await work
        .timed("look fix", () => lookFixStep(work, answers, options.layoutCheck !== false))
        .catch(async (err: unknown) => {
          unlessFatal(err);
          await work.noted({ job: "look fix failed", fault: reasonOf(err) });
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
