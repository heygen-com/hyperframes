import { createHash } from "node:crypto";
import { editedPage, editFile } from "./editFit.js";
import { filledGaps } from "./gapFill.js";
import { isObject } from "./json.js";
import { madeLive } from "./layout.js";
import { placedNow } from "./layoutFix.js";
import { dropFromHere } from "./look.js";
import type { Placed } from "./plan.js";
import { OffOrigin } from "./sameOrigin.js";
import type { Work } from "./work.js";

const GATE_TRIES = 3;
const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 400);

interface Passed {
  last: string;
  seen: string[];
}

const given = (p: Placed) => (p.params && Object.keys(p.params).length ? p.params : null);

/** What a look passed: the page, and the values the effect was given, which the page is made with. */
const hashOf = (page: string, p: Placed) => {
  const values = given(p);
  const text = values ? `${page}\n${JSON.stringify(values)}` : page;
  return createHash("sha256").update(text).digest("hex");
};

async function passedOf(work: Work, id: string): Promise<Passed | null> {
  if (!work.has(`passed-${id}.json`)) return null;
  const kept = await work.json(`passed-${id}.json`);
  if (!isObject(kept) || typeof kept.last !== "string" || !Array.isArray(kept.seen)) return null;
  return {
    last: kept.last,
    seen: kept.seen.filter((one): one is string => typeof one === "string"),
  };
}

/** The effect's page as it is now, recorded once Chrome has opened it and nothing it asked for left its origin. */
export async function passedNow(work: Work, handed: Placed): Promise<void> {
  const p = (await placedNow(work)).find((one) => one.id === handed.id) ?? handed;
  const page = await editedPage(work, p);
  const seen = new Set((await passedOf(work, p.id))?.seen);
  seen.add(hashOf(page, p));
  await work.write(`passed-${p.id}.json`, { last: page, seen: [...seen] });
}

interface Live {
  p: Placed;
  page: string;
  passed: Passed | null;
}

async function liveNow(work: Work): Promise<Live[]> {
  const out: Live[] = [];
  for (const p of await placedNow(work))
    out.push({ p, page: await editedPage(work, p), passed: await passedOf(work, p.id) });
  return out;
}

const unseen = ({ p, page, passed }: Live) =>
  (page !== p.effect.template || given(p) !== null) && !passed?.seen.includes(hashOf(page, p));

async function putBack(work: Work, { p, passed }: Live): Promise<boolean> {
  if (!passed?.seen.includes(hashOf(passed.last, p))) return false;
  await work.write(editFile(p.id), passed.last);
  await madeLive(p, work);
  return true;
}

async function takenOut(work: Work, out: Live[], why: string): Promise<void> {
  if (!out.length) return;
  await dropFromHere(
    work,
    out.map(({ p }) => ({ id: p.id, reason: why })),
  );
}

async function offOriginOut(work: Work, why: string, every: boolean): Promise<void> {
  const live = await liveNow(work);
  const suspects = live.filter(unseen);
  const blamed = every || !suspects.length ? live : suspects;
  const out: Live[] = [];
  for (const one of blamed) if (blamed === live || !(await putBack(work, one))) out.push(one);
  if (!out.length) return;
  await takenOut(work, out, why);
  if (!every) await filledGaps(work).catch(() => []);
}

/** The gate ended without a verdict: only what a look passed stays, and nothing new fills the seconds. */
async function uncheckedOut(work: Work, why: string): Promise<void> {
  const out: Live[] = [];
  for (const one of (await liveNow(work)).filter(unseen))
    if (!(await putBack(work, one).catch(() => false))) out.push(one);
  await takenOut(work, out, why);
}

/**
 * `gate` run until Chrome asks for nothing off the page's origin: an effect on a page no look passed goes back to the
 * last page one did, or comes out. When no such page is left, or the gate is refused again, every effect comes out.
 * A gate that fails any other way leaves only what a look passed, then hands its failure on.
 */
export async function originKept<T>(work: Work, gate: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await gate();
    } catch (err) {
      if (err instanceof OffOrigin && tries < GATE_TRIES) {
        await offOriginOut(work, err.message, tries > 1);
        continue;
      }
      await uncheckedOut(work, `the final check did not finish: ${reasonOf(err)}`);
      throw err;
    }
  }
}
