import { rm } from "node:fs/promises";
import { AskError } from "./ask.js";
import { join } from "node:path";
import { checkLayout, type Checked, type Finding, heldAt, type Moment } from "./layoutCheck.js";
import { keptLayout, LAYOUT_FILE } from "./layoutKept.js";
import { madeLive } from "./layout.js";
import { FILLS, kindOf, THINGS, TITLES } from "./library.js";
import { againOf, coveredIn, dropFromHere, FACE_COVERED } from "./look.js";
import { faceIn } from "./said.js";
import { folderIn } from "./output.js";
import type { Placed } from "./plan.js";
import type { PrelaunchedBrowser } from "../capture/captureCompositionFrame.js";
import { layHere } from "./steps.js";
import type { Work } from "./work.js";

const SMALLER = 0.8;
// Forehead to nose: a card on the chin line or a frame drawn round the head leaves the face readable; one across the eyes does not.
const FACE_MIDDLE = { side: 0.2, up: 0.45, down: 0.1 };

export interface Again {
  id: string;
  part: number;
  ask: string;
}

export interface LayoutDone {
  dropped: { id: string; reason: string }[];
}

// Not `besideFace`: it reads only the kinds the library lists, so an unlisted card (the tilted
// question) would go unchecked.
const nearFace = (p: Placed) =>
  (kindOf(p.effect.id) === TITLES || kindOf(p.effect.id) === THINGS) && !FILLS.has(p.effect.id);

const momentOf = (p: Placed): Moment => ({
  id: p.id,
  start: p.start,
  end: p.end,
  matte: p.effect.slots.includes("main_matte"),
  pictured: nearFace(p),
});

const said = (found: Finding[]) =>
  found.map((one) => (one.text ? `"${one.text}" ${one.kind}` : one.kind)).join("; ");

const byEffect = (found: Finding[], code: Finding["code"]) => {
  const out = new Map<string, Finding[]>();
  for (const one of found.filter((f) => f.code === code))
    out.set(one.id, [...(out.get(one.id) ?? []), one]);
  return out;
};

/** The fit's call again for one effect, told what the layout check saw. */
async function againAsk(work: Work, p: Placed, found: Finding[]): Promise<Again | null> {
  const again = await againOf(work, p.id, (values) => [
    {
      text: `This was laid out and ${p.id} (${p.effect.id}) does not fit the frame: ${said(found)}. The values were:\n${values}\nAnswer with one object, {"params": {...}, "slots": {...}}, holding only the values that change so its text stays inside the frame and inside the box it sits in, and it keeps off the face.`,
    },
  ]);
  if (!again) return null;
  const name = `layout-ask-${p.id}.json`;
  await work.write(name, JSON.stringify(again.ask));
  return { id: p.id, part: again.part, ask: work.file(name) };
}

async function restyled(work: Work, placed: Placed[], ids: Iterable<string>): Promise<void> {
  for (const id of ids) {
    const p = placed.find((one) => one.id === id);
    if (p) await madeLive(p, work);
  }
}

interface Kept {
  checks: unknown[];
  quiet: string[];
  styled: { [id: string]: string[] };
  face_not_checked: { id: string; why: string }[];
  /** Out of place after the first check: checked again by `layoutAgainStep`. */
  pending: { [id: string]: Finding[] };
  asks: Again[];
  asked?: string[];
  shrunk?: string[];
  dropped?: { id: string; reason: string }[];
}

const SHOTS = "layout-shots";
const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function checkedNow(
  work: Work,
  kept: Kept,
  ps: Placed[],
  browser?: PrelaunchedBrowser,
): Promise<Checked> {
  const shots = work.file(SHOTS);
  const result = await checkLayout(work.state.project, ps.map(momentOf), shots, browser);
  const faced = Date.now();
  const clip = await work.clip();
  const motion = await work.motion();
  for (const p of ps.filter(nearFace)) {
    const at = heldAt(p);
    const box = faceIn(motion, clip, at - 0.2, at + 0.2, FACE_MIDDLE);
    const shot = (name: string) => join(shots, `${p.id}.${name}.jpg`);
    const covered = box
      ? await coveredIn(shot("was"), shot("now"), box, clip).catch((err: unknown) => {
          kept.face_not_checked.push({ id: p.id, why: reasonOf(err) });
          return null;
        })
      : null;
    if (covered !== null && covered > FACE_COVERED)
      result.found.push({
        id: p.id,
        at,
        code: "face",
        kind: `it is drawn over the face, ${Math.round(covered * 100)}% of it`,
        text: "",
      });
  }
  result.ms.face = Date.now() - faced;
  kept.checks.push({ effects: ps.map((p) => p.id), ...result });
  return result;
}

const misplaced = (found: Finding[]) => {
  const out = byEffect(found, "out_of_place");
  for (const [id, faces] of byEffect(found, "face"))
    out.set(id, [...(out.get(id) ?? []), ...faces]);
  return out;
};

const placedNow = async (work: Work) => (await layHere(work)).live.map((one) => one.p);
const saved = (work: Work, kept: Kept) => work.write(LAYOUT_FILE, JSON.stringify(kept));

/**
 * Step layout: each effect checked at the moment it is fully in, and the face check on those beside the face. Captions
 * under an effect's text are taken off its seconds; what hides its text is hidden. Text out of the frame or out of its
 * box, or an effect over the face, gets layout-ask-<id>.json: the fit asked again, its answer placed with
 * `place --again <id>`, then `layoutAgainStep`.
 */
export async function layoutFirstStep(
  work: Work,
  prelaunched?: PrelaunchedBrowser,
): Promise<Again[]> {
  const placed = await placedNow(work);
  const before = keptLayout(work);
  const kept: Kept = { checks: [], ...before, face_not_checked: [], pending: {}, asks: [] };
  await rm(work.file(SHOTS), { recursive: true, force: true });
  folderIn(work.dir, work.file(SHOTS));
  const first = await checkedNow(work, kept, placed, prelaunched);
  kept.quiet = [...new Set([...before.quiet, ...byEffect(first.found, "over_captions").keys()])];
  const hidden = new Set<string>();
  for (const [id, found] of byEffect(first.found, "occluded")) {
    const rules = found
      .filter((one) => one.selector)
      .map((one) => `${one.selector} { visibility: hidden !important; }`);
    if (!rules.length) continue;
    kept.styled[id] = [...new Set([...(kept.styled[id] ?? []), ...rules])];
    hidden.add(id);
  }
  await saved(work, kept);
  await restyled(work, placed, hidden);
  for (const [id, found] of misplaced(first.found)) {
    kept.pending[id] = found;
    const p = placed.find((one) => one.id === id);
    const again = p ? await againAsk(work, p, found) : null;
    if (again) kept.asks.push(again);
  }
  await saved(work, kept);
  if (kept.quiet.length || hidden.size) await layHere(work);
  return kept.asks;
}

/** Text still out of place made smaller, unless the effect is over the face: the effects that were. */
function shrinking(kept: Kept, still: Map<string, Finding[]>): string[] {
  const shrunk: string[] = [];
  for (const [id, found] of still) {
    const rules = found
      .filter((one) => one.code === "out_of_place" && one.selector)
      .map((one) => `${one.selector} { zoom: ${SMALLER}; }`);
    if (!rules.length || found.some((one) => one.code === "face")) continue;
    kept.styled[id] = [...new Set([...(kept.styled[id] ?? []), ...rules])];
    shrunk.push(id);
  }
  kept.shrunk = shrunk;
  return shrunk;
}

const keptOf = async (work: Work): Promise<Kept> => {
  const read = (await work.json(LAYOUT_FILE)) as unknown as Partial<Kept>;
  return {
    checks: read.checks ?? [],
    ...keptLayout(work),
    face_not_checked: read.face_not_checked ?? [],
    pending: read.pending ?? {},
    asks: read.asks ?? [],
  };
};

/**
 * What the first check found out of place, checked again once the fit was asked: text still out of place is made
 * smaller, and an effect still wrong after that is taken off. `fixed`: the effects the fit answered for, when known;
 * the rest are not checked again but go straight on.
 */
export async function layoutAgainStep(work: Work, fixed?: string[]): Promise<LayoutDone> {
  if (!work.has(LAYOUT_FILE)) return { dropped: [] };
  const kept = await keptOf(work);
  const pending = new Map(Object.entries(kept.pending));
  if (!pending.size) return { dropped: [] };
  let placed = await placedNow(work);
  const recheck = async (ids: string[]): Promise<Map<string, Finding[]>> => {
    const ps = placed.filter((p) => ids.includes(p.id));
    return ps.length
      ? misplaced((await checkedNow(work, kept, ps)).found)
      : new Map<string, Finding[]>();
  };
  const asked = (fixed ?? [...pending.keys()]).filter((id) => pending.has(id));
  kept.asked = asked;
  const still = new Map([...pending].filter(([id]) => !asked.includes(id)));
  for (const [id, found] of await recheck(asked)) still.set(id, found);
  const shrunk = shrinking(kept, still);
  await saved(work, kept);
  await restyled(work, placed, shrunk);
  placed = await placedNow(work);
  const last = await recheck(shrunk);
  const dropped = [...still]
    .filter(([id]) => !shrunk.includes(id) || last.has(id))
    .map(([id, found]) => ({
      id,
      reason: `it does not fit the frame: ${said(last.get(id) ?? found)}`,
    }));
  kept.dropped = dropped;
  kept.quiet = kept.quiet.filter((id) => !dropped.some((one) => one.id === id));
  kept.pending = {};
  await saved(work, kept);
  if (dropped.length) await dropFromHere(work, dropped);
  else if (shrunk.length || asked.length) await layHere(work);
  return { dropped };
}

/** Both layout steps with the fit asked between them; an account error from the fit stops the run. */
export async function layoutStep(
  work: Work,
  fitAgain: (again: Again) => Promise<boolean>,
  prelaunched?: PrelaunchedBrowser,
): Promise<LayoutDone> {
  const asks = await layoutFirstStep(work, prelaunched);
  const fixed: string[] = [];
  await Promise.all(
    asks.map(async (again) => {
      const ok = await fitAgain(again).catch((err: unknown) => {
        if (err instanceof AskError) throw err;
        return false;
      });
      if (ok) fixed.push(again.id);
    }),
  );
  return layoutAgainStep(work, fixed);
}
