import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { mostFor } from "./count.js";
import { lastsWithin } from "./grid.js";
import type { JsonObject } from "./json.js";
import type { Effect } from "./library.js";
import type { Moment } from "./pick.js";
import { AGAIN_SECONDS, mixed, type Placed } from "./plan.js";
import { fillableIn, planRepaired } from "./planRepair.js";
import { cutInside } from "./shots.js";
import type { Word } from "./words.js";

interface Case {
  name: string;
  seconds: number;
  shots: number[];
  words: Word[];
  moments: Moment[];
  shown: string[];
  allowed: string[];
  plans: JsonObject[];
}
interface Stored extends Pick<Effect, "id" | "slots" | "needs" | "min" | "usual" | "max"> {
  meta: JsonObject;
  defaults: JsonObject;
}

const sweep = JSON.parse(
  readFileSync(new URL("./__fixtures__/sweepPlans.json", import.meta.url), "utf8"),
) as { effects: Stored[]; cases: Case[] };
const library = new Map(
  sweep.effects.map((e): [string, Effect] => [
    e.id,
    {
      ...e,
      name: e.id,
      folder: "",
      skill: "",
      template: Object.keys(e.defaults).length
        ? `<script>const DEFAULTS = ${JSON.stringify(e.defaults)};</script>`
        : "",
    },
  ]),
);

const allowedOf = (one: Case) =>
  new Map(one.allowed.flatMap((id) => (library.has(id) ? [[id, library.get(id)!] as const] : [])));

/** What the plan check refuses that code's repairs answer for: a row off the clip, across a cut or of a length the
 * effect cannot run, and the plan's mix, its overlaps and its empty stretches where a fill fits. */
function refused(given: JsonObject, allowed: Map<string, Effect>, one: Case): string[] {
  const rows = (given.placements as JsonObject[]).map((r) => ({
    effect: allowed.get(String(r.effect))!,
    start: Number(r.start),
    end: Number(r.end),
    series: typeof r.series === "string" ? r.series : undefined,
  }));
  const wrong = rows.flatMap((r) =>
    [
      !r.effect && "an effect not to choose from",
      r.effect && !lastsWithin(r.end - r.start, r.effect.min, r.effect.max) && "a wrong length",
      (r.start < 0 || r.end > one.seconds + 0.05) && "off the clip",
      cutInside(one.shots, r.start, r.end) !== undefined && "across a cut",
    ]
      .filter(Boolean)
      .map((why) => `${String(r.effect?.id)} at ${r.start}: ${String(why)}`),
  );
  const made = rows.map((r) => ({ ...r, id: "", params: {}, slots: {} }) as Placed);
  const fill = fillOf(one, allowed, one.shots);
  return [
    ...wrong,
    ...mixed(
      made,
      one.seconds,
      fillableIn(
        given,
        rows.map((r) => ({ effect: r.effect.id, start: r.start, end: r.end })),
        fill,
      ),
    ),
  ];
}

const fillOf = (one: Case, allowed: Map<string, Effect>, shots: number[]) => ({
  allowed,
  moments: one.moments,
  words: one.words,
  seconds: one.seconds,
  shots,
  shown: [...new Set([...one.shown, ...allowed.keys()])],
});

async function repaired(plan: JsonObject, one: Case): Promise<JsonObject> {
  const allowed = allowedOf(one);
  const rules = {
    allowed,
    words: one.words,
    seconds: one.seconds,
    most: mostFor(one.seconds),
    again: AGAIN_SECONDS,
    fingers: () => false,
    shots: one.shots,
    moments: one.moments,
  };
  const fill = fillOf(one, allowed, one.shots);
  return (await planRepaired(plan, rules, fill, async () => () => false)).given;
}

/** Cuts at seeded random seconds, no two nearer than a cut can be. */
function cutsAt(seed: number, seconds: number, every: number): number[] {
  let state = seed;
  const next = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  const cuts: number[] = [];
  for (let t = next() * every; t < seconds - 0.4; t += 0.4 + next() * every * 2)
    cuts.push(Math.round(t * 100) / 100);
  return cuts;
}

describe("a plan answer, after code's repairs, passes the plan check", () => {
  const recorded = sweep.cases.flatMap((one) =>
    one.plans.map((plan, k) => ({ label: `${one.name} plan ${k + 1}`, one, plan })),
  );

  it.each(recorded)("$label, as recorded", async ({ one, plan }) => {
    expect(refused(await repaired(plan, one), allowedOf(one), one)).toEqual([]);
  });

  const variants = recorded.flatMap(({ label, one, plan }) =>
    [1, 2, 3].flatMap((seed) =>
      [1, 3, 8].map((every) => ({
        label: `${label}, cuts about every ${every} s (seed ${seed})`,
        one: { ...one, shots: cutsAt(seed * 7919 + every, one.seconds, every) },
        plan,
      })),
    ),
  );

  it.each(variants)("$label", async ({ one, plan }) => {
    expect(refused(await repaired(plan, one), allowedOf(one), one)).toEqual([]);
  });
});
