// Steps parts, place and cutout: the plan checked and cut into the parts each fit takes; a fit checked and its effects put
// live on the timeline; a cut-out put in place under its effect.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { copyOver } from "./output.js";
import { type Clip, cutOf } from "./clip.js";
import { Refused } from "./refused.js";
import {
  applied,
  brokenScripts,
  type EditContext,
  answerOf,
  editFile,
  SKIP,
  SKIPPED,
  wordsSaid,
} from "./editFit.js";
import { filledRow, rowMerged } from "./fitApply.js";
import { loopAsk } from "./effectLoop.js";
import { fitBookOf } from "./fitBook.js";
import { withLogo } from "./brand.js";
import { isObject, type Json, type JsonObject, jsonIn, listOf, objectOf } from "./json.js";
import type { Effect } from "./library.js";
import { numbersKept, saidNumbers } from "./numbers.js";
import { mainWords } from "./pageText.js";
import { mostFor } from "./count.js";
import { cardsCapped, cutoutsPaced, type Fill, filledPlan, shownIn } from "./planFill.js";
import { captionBand, cutoutAt, hasCutout, layLive, type Live, madeLive } from "./layout.js";
import { wantsHands } from "./motion.js";
import {
  AGAIN_SECONDS,
  cutOutOf,
  EMPTY_SECONDS,
  emptied,
  fewest,
  mended,
  type Placed,
} from "./plan.js";
import { chosenRows, placements } from "./placements.js";
import { faceIn, faceSaid, noFingers, ridesFingers } from "./said.js";
import { type Ask, imagePart, pickedMoments } from "./read.js";
import { seriesLeft } from "./series.js";
import { fitStyleText } from "./preset.js";
import type { Work } from "./work.js";

export const answerIn = async (file: string): Promise<Json> => {
  const text = await readFile(file, "utf8");
  // A bare SKIP, however it is wrapped, is an answer: the effect is passed on, not asked again.
  if (text.replace(/[\s"'`*.]|^`{3}\w*/g, "").toUpperCase() === SKIP) return SKIP;
  try {
    return JSON.parse(text);
  } catch {
    try {
      return jsonIn(text);
    } catch {
      throw new Refused("the answer holds no JSON");
    }
  }
};

export interface PartRow extends JsonObject {
  id: string;
  effect: string;
  start: number;
  end: number;
  said: string;
}

/** The plan's small slips put right in place, and a stretch left empty closed from its spares. */
async function mend(given: JsonObject, work: Work): Promise<JsonObject> {
  const clip = await work.clip();
  const words = await work.words();
  const spares = listOf(given.spares).filter(isObject);
  const rules = {
    allowed: await work.effects(),
    words,
    seconds: clip.seconds,
    most: mostFor(clip.seconds),
    again: AGAIN_SECONDS,
    fingers: await noFingers(chosenRows(listOf(given.placements), await work.effects()), (a, b) =>
      work.handsIn(a, b),
    ),
    shots: await work.shots(),
  };
  let { given: right, said } = mended(given, rules);
  for (const spare of spares) {
    const rows = listOf(right.placements)
      .filter(isObject)
      .map((r) => ({ start: Number(r.start), end: Number(r.end) }));
    if (!emptied(rows, clip.seconds, EMPTY_SECONDS)) break;
    const placements = [...listOf(right.placements), spare];
    const fingers = await noFingers(chosenRows(placements, await work.effects()), (a, b) =>
      work.handsIn(a, b),
    );
    const tried = mended({ ...right, placements }, { ...rules, fingers }).given;
    if (listOf(tried.placements).length > listOf(right.placements).length) right = tried;
  }
  const counted = numbersKept(right, rules.allowed, saidNumbers(words));
  const capped = cardsCapped(counted.given, rules.allowed);
  const filled = filledPlan(capped.given, await fillOf(work));
  // A stretch filled in code still counts: more than the clip takes are cut down here, never refused.
  const kept: string[] = [];
  right = {
    ...filled.given,
    placements: fewest(
      listOf(filled.given.placements).filter(isObject),
      rules.most,
      clip.seconds,
      kept,
    ),
  };
  said = [...said, ...counted.said, ...capped.said, ...filled.said, ...kept];
  await work.write("mended.json", said);
  return right;
}

/** What a fill in the plan reads: the effects in the order the plan model was shown them. */
async function fillOf(work: Work): Promise<Fill> {
  const ask = work.has("plan-ask.json") ? objectOf(await work.json("plan-ask.json")) : {};
  const allowed = await work.effects();
  return {
    allowed,
    words: await work.words(),
    seconds: (await work.clip()).seconds,
    shots: await work.shots(),
    shown: [
      ...new Set([
        ...shownIn(String(objectOf(listOf(ask.parts)[0] ?? null).text ?? "")),
        ...allowed.keys(),
      ]),
    ],
  };
}

/** The plan with its cut-outs capped, before any is sent to HeyGen; told beside the mending. */
async function cutoutsApart(given: JsonObject, work: Work): Promise<JsonObject> {
  const paced = cutoutsPaced(given, await fillOf(work));
  if (paced.said.length) {
    const before = work.has("mended.json")
      ? listOf(await work.json("mended.json")).map(String)
      : [];
    await work.write("mended.json", [...before, ...paced.said]);
  }
  return paced.given;
}

function cutAhead(made: Placed[], clip: Clip, dir: string): void {
  const first = cutOutOf(made);
  const queue = [...first, ...made.filter((p) => !first.includes(p))];
  const next = async (): Promise<void> => {
    for (let p = queue.shift(); p; p = queue.shift())
      await cutOf(p, clip, dir).catch(() => undefined);
  };
  for (let k = 0; k < 3; k += 1) void next();
}

const needsOf = (effect: Effect): string[] =>
  listOf(objectOf(effect.meta.footage).needs).map(String);

/** The hands of every placed row that counts on them, begun at once: the finger checks first, then the fits' hand text. */
async function handsAhead(given: JsonObject, work: Work): Promise<void> {
  const rows = chosenRows(listOf(given.placements), await work.effects());
  const fingers = rows.filter((row) => ridesFingers(row.effect));
  const moving = rows.filter(
    (row) => !fingers.includes(row) && wantsHands(row.effect.meta, needsOf(row.effect)),
  );
  for (const row of [...fingers, ...moving])
    work.handsIn(row.start, row.end).catch(() => undefined);
}

/** Step parts: the plan model's answer checked; on ok, the fit calls' inputs. */
export async function partsStep(work: Work, planFile: string): Promise<{ asks: string[] }> {
  return { asks: await Promise.all((await partsBegun(work, planFile)).asks) };
}

/** The plan checked, and each fit call's input as soon as it is written: a part whose effects follow no hand
 * does not wait for the hands read for another part. Before the `last` answer, a series item left out goes back. */
export async function partsBegun(
  work: Work,
  planFile: string,
  last = true,
): Promise<{ asks: Promise<string>[] }> {
  const answer = await answerIn(planFile);
  if (!isObject(answer)) throw new Refused("The plan is one JSON object.");
  if (!work.preset && !last) {
    const left = seriesLeft(answer, await pickedMoments(work), await work.words());
    if (left.length) throw new Refused(`Nothing was written: ${left.join("; ")}.`);
  }
  await handsAhead(answer, work);
  // A style's plan is taken as written: its rules are its own.
  // Nothing is sent to HeyGen for the plan's effects before this: the opening's own cut-out is the only one going.
  const right = await cutoutsApart(work.preset ? answer : await mend(answer, work), work);
  await work.write("auto-plan.json", right);
  const { given, made } = await placements(right, work, true);
  cutAhead(made, await work.clip(), work.dir);
  if (work.preset) await work.write("captions.json", listOf(given.captions));
  else await work.write("chosen.json", { style: given.style ?? null, key: given.key ?? [] });
  const groups = made.map((p) => [p]);
  const words = await work.words();
  const said = (p: Placed) =>
    words
      .filter((w) => w.end > p.start && w.start < p.end)
      .map((w) => w.text)
      .join(" ");
  await work.write(
    "parts.json",
    groups.map((some) =>
      some.map((p) => ({
        id: p.id,
        effect: p.effect.id,
        start: p.start,
        end: p.end,
        ...(p.series ? { series: p.series } : {}),
        said: said(p),
      })),
    ),
  );
  const books = await fitBookOf(work);
  const asks = made.map(async (p, k) => {
    // Every effect is asked: its values fit it to the person even where it has no words of its own.
    const book = await books(p);
    await work.write(bookFile(p.id), book);
    const ask: Ask = {
      job: "fit",
      parts: [
        { text: loopAsk(p, book.text, p.effect.template) },
        ...(book.image ? [await imagePart(book.image)] : []),
      ],
    };
    await work.write(`fit-ask-${k + 1}.json`, JSON.stringify(ask));
    return work.file(`fit-ask-${k + 1}.json`);
  });
  // Each is awaited later by its own fit; a failure is that fit's, never the process's.
  for (const one of asks) one.catch(() => undefined);
  return { asks };
}

const bookFile = (id: string) => `book-${id}.json`;

/** The facts an effect's first ask was given, for the rounds after it. */
export async function bookOf(
  work: Work,
  p: Placed,
): Promise<{ text: string; image: string | null }> {
  const book = objectOf(await work.json(bookFile(p.id)).catch(() => ({})));
  return {
    text: typeof book.text === "string" ? book.text : "",
    image: typeof book.image === "string" ? book.image : null,
  };
}

/** What every edit ask is told beside the page: the words, the head and the style, for one effect at a time. */
export async function editContextOf(work: Work): Promise<(p: Placed) => Promise<EditContext>> {
  const clip = await work.clip();
  const words = await work.words();
  const motion = await work.motion();
  const style = await work.style();
  const band = work.preset ? null : await captionBand(work);
  const worn = work.preset
    ? fitStyleText(work.preset)
    : style
      ? `The video's style: words on the picture ${style.colours.words}, the one accent ${style.colours.accent}, a card or paper ${style.colours.paper} with ink ${style.colours.ink}; heading and body fonts ${style.fonts.map((f) => `"${f}"`).join(" and ")}.${band ? ` The captions run in y ${band[0]} to ${band[1]} of the frame.` : ""}`
      : null;
  return async (p) => ({
    words: wordsSaid(words, p),
    face: faceSaid(faceIn(motion, clip, p.start, p.end)),
    frame: { width: clip.width, height: clip.height },
    style: worn,
  });
}

export async function partsOfWork(work: Work): Promise<PartRow[][]> {
  return listOf(await work.json("parts.json")).map((rows) =>
    listOf(rows)
      .filter(isObject)
      .map((r) => ({
        ...r,
        id: String(r.id),
        effect: String(r.effect),
        start: Number(r.start),
        end: Number(r.end),
        said: String(r.said ?? ""),
      })),
  );
}

/** The planned placements, as checked when the plan was taken. */
export async function planned(work: Work): Promise<Placed[]> {
  return work.checked("auto-plan.json", async (given) => (await placements(given, work)).made);
}

/** The last effect of the plan, which carries the logo when the brand has one. */
export async function closingOf(work: Work): Promise<string | null> {
  if (!work.brand?.logo) return null;
  const all = await planned(work);
  return (
    all.reduce<Placed | null>((last, p) => (!last || p.start > last.start ? p : last), null)?.id ??
    null
  );
}

/** The plan's row for an effect whose page is edited: code sets only what follows the brand, the logo on the last. */
async function rowOf(row: PartRow, work: Work): Promise<JsonObject> {
  const closing = await closingOf(work);
  const meta = row.id === closing ? (await work.effects()).get(row.effect)?.meta : undefined;
  return {
    effect: row.effect,
    start: row.start,
    end: row.end,
    ...(row.series ? { series: row.series } : {}),
    params: withLogo({}, meta, work.brand),
    slots: {},
  };
}

/** One effect on the timeline as an event names it. `detail`: the words its page shows first, when it shows any. */
export interface OnTimeline {
  id: string;
  effect: string;
  start: number;
  end: number;
  live: boolean;
  detail?: string;
}

export interface Layers {
  type: "layers";
  captions: number;
  effects: OnTimeline[];
}

/** An effect on the timeline as the run's events name it. */
export const shownOf = ({ p, live, detail }: Live): OnTimeline => ({
  id: p.id,
  effect: p.effect.id,
  start: p.start,
  end: p.end,
  live,
  ...(detail ? { detail } : {}),
});

/** What is on the timeline now, as the run's layers event says it. */
export const layersOf = (laid: { captions: number; live: Live[] }): Layers => ({
  type: "layers",
  captions: laid.captions,
  effects: laid.live.map(shownOf),
});

export interface Placing {
  /** index.html as this step left it. */
  layers: Layers;
  placed: Live[];
  /** The effects waiting for their cut-out: the seconds to send, cut out of the clip. */
  cutouts: { id: string; source: string }[];
  dropped: { id: string; reason: string }[];
}

// Edits that do not apply go back to the model once; a second miss takes the effect off.
const editsRefused = new Set<string>();
function onceRefused(key: string, make: () => string): string {
  try {
    return make();
  } catch (err) {
    if (!(err instanceof Refused) || !editsRefused.has(key)) {
      editsRefused.add(key);
      throw err;
    }
    throw new Error(err.message);
  }
}

/** Step place: the values answered for one effect put in its row the old way, then the edits answered made to its page,
 * and the effect live on the timeline; SKIP leaves its seconds to be filled. With `again`, the values merge over the
 * row's own and the edits apply to the page as that effect's last edits left it. */
export async function placeStep(
  work: Work,
  fitFile: string,
  part: number | null,
  _last: boolean,
  again: string | null = null,
): Promise<Placing> {
  const parts = await partsOfWork(work);
  const k = part ?? parts.findIndex((rows) => rows.some((row) => row.id === again)) + 1;
  if (!k)
    throw new Refused(
      again ? `${again} is not one of the planned effects.` : "Say which part the answer is for.",
    );
  const row = parts[k - 1]?.find((one) => !again || one.id === again);
  if (!row) throw new Refused(`Part ${k} has no ${again ?? "effect"}.`);
  const effect = (await work.effects()).get(row.effect);
  if (!effect) throw new Refused(`${row.effect} is not in the library.`);
  const answer = answerOf(await answerIn(fitFile));
  if (answer === SKIP) {
    const out = { placed: [], cutouts: [], dropped: [{ id: row.id, reason: SKIPPED }] };
    return { ...out, layers: await remember(work, out) };
  }
  const file = `auto-plan-${k}.json`;
  const before = again && work.has(file) ? listOf(await work.json(file)).filter(isObject) : [];
  const at = before.findIndex(
    (r) => r.effect === row.effect && Math.abs(Number(r.start) - row.start) < 0.05,
  );
  const now = before[at];
  const base =
    again && work.has(editFile(row.id))
      ? await readFile(work.file(editFile(row.id)), "utf8")
      : effect.template;
  const page = onceRefused(again ? `${row.id} again` : row.id, () => {
    const made = applied(base, answer.edits);
    const broken = brokenScripts(made);
    if (broken.length)
      throw new Refused(`after these edits the page's script does not parse: ${broken.join("; ")}`);
    return made;
  });
  const filled = !answer.params
    ? (now ?? (await rowOf(row, work)))
    : again
      ? await rowMerged(work, row, now, answer.params, page)
      : await filledRow(work, row, { params: answer.params, slots: {} }, page);
  await work.write(editFile(row.id), page);
  const made = at >= 0 ? before.map((one, n) => (n === at ? filled : one)) : [filled];
  await work.write(file, made);
  const placed = (await placements(made, work)).made;
  const out: Omit<Placing, "layers"> = { placed: [], cutouts: [], dropped: [] };
  const clip = await work.clip();
  for (const p of placed) {
    if (cutOutOf([p]).length && !hasCutout(work, p)) {
      const source = work.file(`src-${p.id}.mp4`);
      await copyOver(await cutOf(p, clip, work.dir), source);
      out.cutouts.push({ id: p.id, source });
      // Live until its cut-out comes over a stand-in with no one in front, so it is looked at and measured like any.
      await madeLive(p, work).then(
        (live) => out.placed.push(live),
        () => undefined,
      );
      continue;
    }
    try {
      out.placed.push(await madeLive(p, work));
    } catch (err) {
      out.dropped.push({ id: p.id, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return { ...out, layers: await remember(work, out) };
}

/** Step cutout: the cut-out of one effect's seconds, put under it, and the effect placed. */
export async function cutoutStep(work: Work, id: string, file: string): Promise<Placing> {
  const parts = await partsOfWork(work);
  const k = parts.findIndex((rows) => rows.some((r) => r.id === id));
  if (k < 0) throw new Refused(`${id} is not one of the planned effects.`);
  const p = (await placements(await work.json(`auto-plan-${k + 1}.json`), work)).made.find(
    (one) => one.id === id,
  );
  if (!p) throw new Refused(`${id} has not been fitted: run place for part ${k + 1} first.`);
  await copyOver(file, cutoutAt(work, p));
  const out: Omit<Placing, "layers"> = { placed: [], cutouts: [], dropped: [] };
  try {
    out.placed.push(await madeLive(p, work));
  } catch (err) {
    out.dropped.push({ id, reason: err instanceof Error ? err.message : String(err) });
  }
  return { ...out, layers: await remember(work, out) };
}

// Parts are placed side by side in a run: what they keep in here.json is written one at a time.
let remembering: Promise<unknown> = Promise.resolve();

/** What is on the timeline and what was left out, kept in the work folder; index.html laid again with all of it. */
export function remember(work: Work, out: Omit<Placing, "layers">): Promise<Layers> {
  const next = remembering.then(() => rememberNow(work, out));
  remembering = next.catch(() => undefined);
  return next;
}

async function rememberNow(work: Work, out: Omit<Placing, "layers">): Promise<Layers> {
  const here = work.has("here.json") ? objectOf(await work.json("here.json")) : {};
  const notes = objectOf(here.notes);
  const left = objectOf(here.left_out);
  for (const one of out.placed) {
    notes[one.p.id] = one.notes;
    delete left[one.p.id];
  }
  for (const one of out.dropped) {
    left[one.id] = one.reason;
    delete notes[one.id];
  }
  await work.write("here.json", { notes, left_out: left });
  return layersOf(await layHere(work));
}

/** The effects on screen: the captions give way only to these, so the seconds of one planned and never shown, for
 * whatever reason it was not, keep their captions. */
export const onScreen = (live: Live[]): Placed[] => live.map((one) => one.p);

/** Every effect placed so far, and the captions, on the timeline. */
export async function layHere(work: Work): Promise<{ captions: number; live: Live[] }> {
  const here = work.has("here.json") ? objectOf(await work.json("here.json")) : {};
  const notes = objectOf(here.notes);
  const parts = await partsOfWork(work);
  const live: Live[] = [];
  for (const [k, rows] of parts.entries()) {
    if (!rows.some((r) => r.id in notes) || !work.has(`auto-plan-${k + 1}.json`)) continue;
    const made = await work.checked(
      `auto-plan-${k + 1}.json`,
      async (given) => (await placements(given, work)).made,
    );
    for (const p of made)
      if (p.id in notes)
        live.push({
          p,
          live: true,
          notes: listOf(notes[p.id]).map(String),
          ...(await detailOf(p, work)),
        });
  }
  const captions = await layLive(live, onScreen(live), work);
  return { captions, live };
}

/** The words an effect's live page shows first; nothing when the page is not there yet or shows no words. */
async function detailOf(p: Placed, work: Work): Promise<{ detail?: string }> {
  const page = await readFile(
    join(work.state.project, "compositions", `auto-${p.id}.html`),
    "utf8",
  ).catch(() => "");
  const words = page
    ? mainWords(page, p.effect.template, listOf(p.effect.meta.text_slots).map(String))
    : null;
  return words ? { detail: words } : {};
}
