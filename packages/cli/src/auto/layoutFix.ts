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

/**
 * Step layout: each effect checked at the moment it is fully in, and the face check on those beside the face. Captions
 * under an effect's text are taken off its seconds; what hides its text is hidden; text out of the frame or out of its
 * box, or an effect over the face, is asked of the fit again once, then text is made smaller, then the effect is taken
 * off.
 */
export async function layoutStep(
  work: Work,
  fitAgain: (again: Again) => Promise<boolean>,
  prelaunched?: PrelaunchedBrowser,
): Promise<LayoutDone> {
  const project = work.state.project;
  const placedNow = async () => (await layHere(work)).live.map((one) => one.p);
  let placed = await placedNow();
  const kept = keptLayout(work);
  const unchecked: { id: string; why: string }[] = [];
  const record: Record<string, unknown> = { checks: [] as unknown[], face_not_checked: unchecked };
  const shots = work.file("layout-shots");
  await rm(shots, { recursive: true, force: true });
  folderIn(work.dir, shots);
  const clip = await work.clip();
  const checked = async (ps: Placed[], browser?: PrelaunchedBrowser): Promise<Checked> => {
    const result = await checkLayout(project, ps.map(momentOf), shots, browser);
    const faced = Date.now();
    const motion = await work.motion();
    for (const p of ps.filter(nearFace)) {
      const at = heldAt(p);
      const box = faceIn(motion, clip, at - 0.2, at + 0.2, FACE_MIDDLE);
      const shot = (name: string) => join(shots, `${p.id}.${name}.jpg`);
      const covered = box
        ? await coveredIn(shot("was"), shot("now"), box, clip).catch((err: unknown) => {
            unchecked.push({ id: p.id, why: err instanceof Error ? err.message : String(err) });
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
    (record.checks as unknown[]).push({ effects: ps.map((p) => p.id), ...result });
    return result;
  };
  const save = () => work.write(LAYOUT_FILE, { ...record, ...kept });

  const first = await checked(placed, prelaunched);
  const quiet = new Set([...kept.quiet, ...byEffect(first.found, "over_captions").keys()]);
  kept.quiet = [...quiet];
  const hidden = new Set<string>();
  for (const [id, found] of byEffect(first.found, "occluded")) {
    const rules = found
      .filter((one) => one.selector)
      .map((one) => `${one.selector} { visibility: hidden !important; }`);
    if (!rules.length) continue;
    kept.styled[id] = [...new Set([...(kept.styled[id] ?? []), ...rules])];
    hidden.add(id);
  }
  await save();
  await restyled(work, placed, hidden);
  const misplaced = (found: Finding[]) => {
    const out = byEffect(found, "out_of_place");
    for (const [id, faces] of byEffect(found, "face"))
      out.set(id, [...(out.get(id) ?? []), ...faces]);
    return out;
  };
  const wrongAt = misplaced(first.found);

  const asked: string[] = [];
  await Promise.all(
    [...wrongAt].map(async ([id, found]) => {
      const p = placed.find((one) => one.id === id);
      const again = p ? await againAsk(work, p, found) : null;
      const fixed = again
        ? await fitAgain(again).catch((err: unknown) => {
            if (err instanceof AskError) throw err;
            return false;
          })
        : false;
      if (fixed) asked.push(id);
    }),
  );
  record.asked = asked;
  placed = await placedNow();
  const recheck = async (ids: string[]): Promise<Map<string, Finding[]>> => {
    const ps = placed.filter((p) => ids.includes(p.id));
    return ps.length ? misplaced((await checked(ps)).found) : new Map<string, Finding[]>();
  };
  const rechecked = await recheck(asked);
  const still = new Map([...wrongAt].filter(([id]) => !asked.includes(id)));
  for (const [id, found] of rechecked) still.set(id, found);
  const shrunk: string[] = [];
  for (const [id, found] of still) {
    const rules = found
      .filter((one) => one.code === "out_of_place" && one.selector)
      .map((one) => `${one.selector} { zoom: ${SMALLER}; }`);
    if (!rules.length || found.some((one) => one.code === "face")) continue;
    kept.styled[id] = [...new Set([...(kept.styled[id] ?? []), ...rules])];
    shrunk.push(id);
  }
  record.shrunk = shrunk;
  await save();
  await restyled(work, placed, shrunk);
  const last = await recheck(shrunk);
  const dropped = [...still]
    .filter(([id]) => !shrunk.includes(id) || last.has(id))
    .map(([id, found]) => ({
      id,
      reason: `it does not fit the frame: ${said(last.get(id) ?? found)}`,
    }));
  record.dropped = dropped;
  kept.quiet = kept.quiet.filter((id) => !dropped.some((one) => one.id === id));
  await save();
  if (dropped.length) await dropFromHere(work, dropped);
  else if (kept.quiet.length || Object.keys(kept.styled).length) await layHere(work);
  return { dropped };
}
