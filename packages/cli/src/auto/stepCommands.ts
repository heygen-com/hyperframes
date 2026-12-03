// The offline steps of `hyperframes auto` as one dispatch over plain flag values: the CLI's commands and the
// stand-alone steps bundle both run a step through here, so they answer the same JSON.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { finishStep } from "./look.js";
import { lookFixStep, lookStep } from "./lookRound.js";
import { workFolder } from "./output.js";
import { readStep } from "./read.js";
import { Refused } from "./refused.js";
import { layoutAgainStep, layoutFirstStep } from "./layoutFix.js";
import { cutoutStep, layersOf, layHere, type Placing, placeStep, partsStep } from "./steps.js";
import { Work } from "./work.js";

export const STEPS = [
  "read",
  "parts",
  "place",
  "cutout",
  "layout",
  "look",
  "faults",
  "finish",
] as const;
export type StepName = (typeof STEPS)[number];
export type StepArgs = Readonly<Record<string, unknown>>;

/** Flags that do not make sense together or a flag that is missing: the caller's mistake, not the model's. */
export class StepUsageError extends Error {}

const given = (args: StepArgs, name: string): string | undefined => {
  const value = args[name];
  return typeof value === "string" && value ? value : undefined;
};

const needed = (args: StepArgs, name: string): string => {
  const value = given(args, name);
  if (value === undefined) throw new StepUsageError(`--${name} is needed`);
  return value;
};

const shown = (placing: Omit<Placing, "cutouts">) => ({
  placed: placing.placed.map(({ p, notes }) => ({
    id: p.id,
    effect: p.effect.id,
    start: p.start,
    end: p.end,
    notes,
  })),
  dropped: placing.dropped,
  layers: placing.layers,
});

/** The part `place` fits: --part, else the k of a fit-<k>.json, else none for --again. */
function partOf(args: StepArgs): number | null {
  const named = given(args, "part") ?? /fit-(\d+)/.exec(basename(needed(args, "fit")))?.[1];
  const k = named === undefined ? null : Number(named);
  if (k === null ? !given(args, "again") : !Number.isInteger(k) || k < 1)
    throw new StepUsageError(
      "--part is the part's number, or --fit is named fit-<k>.json, or --again names the effect",
    );
  return k;
}

async function readOutput(args: StepArgs, status: (message: string) => void): Promise<object> {
  const project = resolve(given(args, "project") ?? ".");
  const dir = resolve(given(args, "out") ?? resolve(project, ".hyperframes", "auto"));
  const style = given(args, "style");
  const work = await Work.create(
    dir,
    {
      project,
      library: resolve(needed(args, "library")),
      clip: needed(args, "clip"),
      run_id: given(args, "run-id") ?? randomUUID(),
      ...(style ? { style } : {}),
    },
    status,
  );
  try {
    return {
      run_id: work.state.run_id,
      work: work.dir,
      ...(await readStep(work, given(args, "note") ?? "")),
    };
  } finally {
    await work.close();
  }
}

async function layoutOutput(work: Work, recheck: boolean, look: boolean): Promise<object> {
  const done = recheck
    ? await layoutAgainStep(work)
    : { asks: await layoutFirstStep(work, undefined, look) };
  return { ...done, layers: layersOf(await layHere(work)) };
}

async function onWork(
  name: Exclude<StepName, "read">,
  args: StepArgs,
  work: Work,
): Promise<object> {
  switch (name) {
    case "parts":
      return partsStep(work, resolve(needed(args, "plan")));
    case "place": {
      const done = await placeStep(
        work,
        resolve(needed(args, "fit")),
        partOf(args),
        args.last === true,
        given(args, "again") ?? null,
      );
      return { ...shown(done), cutouts: done.cutouts };
    }
    case "cutout":
      return shown(await cutoutStep(work, needed(args, "id"), resolve(needed(args, "file"))));
    case "layout":
      return layoutOutput(work, args.recheck === true, args.look !== false);
    case "look": {
      const looking = await lookStep(work);
      return {
        ask: looking.ask,
        effects: looking.asks.map(({ id, ask }) => ({ id, ask })),
        not_looked: looking.not_looked,
      };
    }
    case "faults": {
      const done = await lookFixStep(work);
      return { ...done, layers: layersOf(await layHere(work)) };
    }
    case "finish":
      // The look's answers are made first when `faults` was not run, as `run` makes them before it finishes.
      await lookFixStep(work);
      return finishStep(work);
  }
}

/** One step's answer, without the `ok`: throws Refused for a model's wrong answer, StepUsageError for the caller's. */
export async function stepOutput(
  name: StepName,
  args: StepArgs,
  status: (message: string) => void,
): Promise<object> {
  if (name === "read") return readOutput(args, status);
  if (name === "place") partOf(args);
  const named = given(args, "project");
  const project = named ? resolve(named) : undefined;
  const dir = workFolder(project ?? process.cwd(), resolve(needed(args, "work")), {
    byCurrentFolder: !project,
  });
  if (!existsSync(join(dir, "state.json")))
    throw new StepUsageError(
      `${dir} is not an Auto work folder: run \`hyperframes auto read\` first`,
    );
  const work = await Work.open(dir, status, project);
  try {
    return await onWork(name, args, work);
  } finally {
    await work.close();
  }
}

/** The JSON a failed step prints: a refusal is asked again with its reason; anything else stops the run. */
export function failureOf(err: unknown, message: string): object {
  if (err instanceof Refused)
    return { ok: false, refused: message, error: { code: "refused", message } };
  if (err instanceof StepUsageError) return { ok: false, error: { code: "usage", message } };
  return { ok: false, error: { code: "runtime_error", message } };
}
