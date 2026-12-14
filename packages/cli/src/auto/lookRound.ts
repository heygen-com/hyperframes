// The look round: every fitted effect looked at once as the finished film shows it, captions over it, at the moments its
// words are on screen, and the model told what the checks in code still find. It answers OK or edits to the effect's own
// page; the edits are made, the code checks run once more, and what is still wrong is taken off and its seconds filled.
// The one model round that puts an effect right after its fit.
import { readdir, rm } from "node:fs/promises";
import { Refused } from "./refused.js";
import {
  applied,
  brokenScripts,
  type Edit,
  type EditContext,
  editedPage,
  editFile,
  editsOf,
  SAID_LINE,
  SKIP,
} from "./editFit.js";
import { filledGaps } from "./gapFill.js";
import { isObject, type Json, jsonIn, type JsonObject, listOf, objectOf } from "./json.js";
import { type Finding, heldAt } from "./layoutCheck.js";
import { sorted, takenOff } from "./layoutCode.js";
import {
  byEffect,
  captionsAway,
  checkedNow,
  type Kept,
  keptOf,
  misplaced,
  placedNow,
  SHOTS,
} from "./layoutFix.js";
import { LAYOUT_FILE } from "./layoutKept.js";
import { madeLive } from "./layout.js";
import { dropFromHere, LOOKED_FILE } from "./look.js";
import { lookFrames } from "./lookFrames.js";
import { folderIn } from "./output.js";
import type { PrelaunchedBrowser } from "../capture/captureCompositionFrame.js";
import type { Placed } from "./plan.js";
import { type Ask, imagePart } from "./read.js";
import { OffOrigin } from "./sameOrigin.js";
import { editContextOf, layHere } from "./steps.js";
import type { Work } from "./work.js";

export const OK = "OK";
/** The answers, {"<id>": answer}, as the step commands are given them. */
const LOOK_FILE = "look.json";
const LOOK_SHOTS = "look-shots";

const lookAskFile = (id: string): string => `look-ask-${id}.json`;
const lookAnswerFile = (id: string): string => `look-${id}.json`;

const seconds = (value: number) => String(Math.round(value * 100) / 100);
const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 400);

/** What the checks in code found, as the model is told it: seconds from the effect's start. */
const foundText = (p: Placed, found: Finding[]) =>
  found
    .map(
      (one) =>
        `${one.text ? `"${one.text}" ` : ""}${one.kind} (at ${seconds(Math.max(0, one.at - p.start))} s)`,
    )
    .join("; ");

/** The look's question: the frames, what to look for, what code found, and the page to edit. */
function lookText(
  p: Placed,
  context: EditContext,
  page: string,
  at: number[],
  found: Finding[],
): string {
  const moments = at.map((t) => `${seconds(Math.max(0, t - p.start))} s`).join(", ");
  return [
    `This is how the effect "${p.effect.name}" looks in the finished film: ${at.length === 1 ? "one frame" : `${at.length} frames`}, at ${moments} from its start, each a moment its words are on screen, with the film's captions over it as the viewer sees them. It plays from ${seconds(p.start)} to ${seconds(p.end)} s of the clip; the file below is its own page, whose timeline starts at 0 with it.`,
    `Does it look right? Look for words piled on each other, words cut off by the frame or by their box, words run together with no space between them, the effect covering the face, words that repeat what the captions say at the same moment, words that are hard to read against what is behind them, a picture or icon that does not match what is said, and a caption or subtitle bar of the template's own (the video has its own captions: take it out). A picture or icon that does not fit is replaced with a simple inline SVG icon that fits what is said, or removed if none can be drawn.`,
    found.length
      ? `The check on screen also found these, to put right in the same edits: ${foundText(p, found)}.`
      : null,
    `If it is right, reply only ${OK}. If not, reply only a JSON list of edits to the file, [{"old": "...", "new": "..."}], applied in order: each "old" copied exactly from the file and found there once. Change only what must change; do not rewrite the file.`,
    `${SAID_LINE}\n${context.words}`,
    `The frame is ${context.frame.width}x${context.frame.height} px. ${context.face}`,
    context.style,
    `The file:\n${page}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The look's answer: OK, or the edits; an answer of any other shape is refused. */
function lookAnswerOf(given: Json): Edit[] | typeof OK {
  const wrong = `answer only ${OK}, or a JSON list of {"old", "new"} edits`;
  if (typeof given === "string") {
    if (/^\W*OK\W*$/i.test(given.trim())) return OK;
    let parsed: Json;
    try {
      parsed = jsonIn(given);
    } catch {
      throw new Refused(wrong, "bad_answer");
    }
    if (typeof parsed === "string") throw new Refused(wrong, "bad_answer");
    return lookAnswerOf(parsed);
  }
  if (isObject(given) && (given.ok === true || given.fault === null)) return OK;
  const edits = editsOf(given);
  if (edits === SKIP) throw new Refused(wrong, "bad_answer");
  return edits.length ? edits : OK;
}

export interface Looking {
  /** look-ask.json: {"asks": [{"id", "job": "look", "parts"}]}, one look call per effect. */
  ask: string;
  /** Each effect's call, also on its own in look-ask-<id>.json. */
  asks: { id: string; job: "look"; ask: string; at: number[] }[];
  not_looked: { id: string; why: string }[];
}

async function cleared(work: Work): Promise<void> {
  const old = (await readdir(work.dir)).filter((name) =>
    /^look(?:-ask)?(?:-[\w.-]+)?\.json$|^looked\.json$/.test(name),
  );
  await Promise.all(old.map((name) => rm(work.file(name), { force: true })));
}

/** The pending findings the layout check left for the look, and the layout as kept. */
async function layoutNow(work: Work): Promise<{ kept: Kept | null; before: JsonObject }> {
  if (!work.has(LAYOUT_FILE)) return { kept: null, before: {} };
  return { kept: await keptOf(work), before: objectOf(await work.json(LAYOUT_FILE)) };
}

/** Step look: frames of every fitted effect as the film shows it, and one look call's input per effect. */
export async function lookStep(work: Work, prelaunched?: PrelaunchedBrowser): Promise<Looking> {
  await cleared(work);
  const placed = await placedNow(work);
  const pending = (await layoutNow(work)).kept?.pending ?? {};
  const ps = placed.filter((p) => work.has(editFile(p.id)) || pending[p.id]?.length);
  const shots = work.file(LOOK_SHOTS);
  await rm(shots, { recursive: true, force: true });
  folderIn(work.dir, shots);
  const framed = ps.length
    ? await work.timed("look frames", () =>
        lookFrames(
          work.state.project,
          ps.map((p) => ({
            id: p.id,
            start: p.start,
            end: p.end,
            otherwise: pending[p.id]?.length ? heldAt(p) : null,
          })),
          shots,
          prelaunched,
        ),
      )
    : [];
  const context = await editContextOf(work);
  const out: Looking = { ask: work.file("look-ask.json"), asks: [], not_looked: [] };
  const all: { id: string; job: "look"; parts: Ask["parts"] }[] = [];
  const effects: JsonObject = {};
  for (const p of ps) {
    const frames = framed.find((one) => one.id === p.id);
    if (!frames?.files.length) {
      out.not_looked.push({ id: p.id, why: "it shows no words" });
      continue;
    }
    const found = pending[p.id] ?? [];
    const text = lookText(p, await context(p), await editedPage(work, p), frames.at, found);
    const ask: Ask = {
      job: "look",
      parts: [{ text }, ...(await Promise.all(frames.files.map(imagePart)))],
    };
    await work.write(lookAskFile(p.id), JSON.stringify(ask));
    all.push({ id: p.id, job: "look", parts: ask.parts });
    out.asks.push({ id: p.id, job: "look", ask: work.file(lookAskFile(p.id)), at: frames.at });
    effects[p.id] = { at: frames.at, found: found.length ? foundText(p, found) : null };
  }
  await work.write("look-ask.json", JSON.stringify({ asks: all }));
  await work.write(LOOKED_FILE, { effects, not_looked: out.not_looked, applied: false });
  return out;
}

export interface LookDone {
  dropped: { id: string; reason: string }[];
  effects: JsonObject;
}

/** The answer's edits made to the effect's page and the effect made live again; a page they do not apply to stays. */
async function editedBy(
  work: Work,
  p: Placed,
  edits: Edit[],
  befores: Map<string, string>,
): Promise<string | null> {
  const before = await editedPage(work, p);
  let page: string;
  try {
    page = applied(before, edits);
    const broken = brokenScripts(page);
    if (broken.length) return `after these edits the page's script does not parse: ${broken[0]}`;
  } catch (err) {
    return reasonOf(err);
  }
  await work.write(editFile(p.id), page);
  befores.set(p.id, before);
  try {
    await madeLive(p, work);
    return null;
  } catch (err) {
    await work.write(editFile(p.id), before);
    return reasonOf(err);
  }
}

async function putBack(
  work: Work,
  placed: Placed[],
  befores: Map<string, string>,
  effects: JsonObject,
  why: string,
): Promise<void> {
  for (const [id, page] of befores) {
    await work.write(editFile(id), page);
    const p = placed.find((one) => one.id === id);
    if (p) await madeLive(p, work).catch(() => undefined);
    objectOf(effects[id]).not_made = why;
  }
}

/** The effects changed and the effects code found wrong, checked once more: what is still wrong, by effect. */
async function checkedAgain(
  work: Work,
  kept: Kept,
  ids: string[],
): Promise<Map<string, Finding[]>> {
  folderIn(work.dir, work.file(SHOTS));
  const placed = await placedNow(work);
  const ps = placed.filter((p) => ids.includes(p.id));
  if (!ps.length) return new Map();
  const { found } = await checkedNow(work, kept, ps);
  // New words under the captions: the captions move off them, as on the first check.
  const over = [...byEffect(found, "over_captions").keys()].filter((id) => ids.includes(id));
  if (over.length) await captionsAway(work, kept, placed, over);
  const still = new Map<string, Finding[]>();
  for (const [id, all] of misplaced(found)) {
    const { out } = sorted(all);
    if (out.length) still.set(id, out);
  }
  return still;
}

/**
 * Step faults, and the end of the look round in a run: the look answers (look.json, or as given) made, the code checks
 * run once more on what changed and what they had found wrong, and what is still wrong taken off and its seconds filled.
 * `check` false (no layout check) only makes the edits.
 */
// fallow-ignore-next-line complexity
export async function lookFixStep(
  work: Work,
  given?: Record<string, Json>,
  check = true,
): Promise<LookDone> {
  const looked = work.has(LOOKED_FILE) ? objectOf(await work.json(LOOKED_FILE)) : {};
  if (looked.applied === true) return { dropped: [], effects: objectOf(looked.effects) };
  const answers =
    given ?? (work.has(LOOK_FILE) ? objectOf(await work.json(LOOK_FILE).catch(() => ({}))) : {});
  const { kept, before } = await layoutNow(work);
  const pending = kept?.pending ?? {};
  const effects = objectOf(looked.effects);
  if (!Object.keys(effects).length && !Object.keys(pending).length)
    return { dropped: [], effects: {} };
  if (given) await work.write(LOOK_FILE, given);
  const placed = await placedNow(work);
  const changed: string[] = [];
  const befores = new Map<string, string>();
  for (const [id, was] of Object.entries(effects)) {
    const p = placed.find((one) => one.id === id);
    const record = { ...objectOf(was) };
    effects[id] = record;
    if (!p) continue;
    const answer = answers[id];
    if (answer === undefined) {
      record.answer = "none";
      continue;
    }
    await work.write(lookAnswerFile(id), answer);
    let read: Edit[] | typeof OK;
    try {
      read = lookAnswerOf(answer);
    } catch (err) {
      record.answer = `not read: ${reasonOf(err)}`;
      continue;
    }
    if (read === OK) {
      record.answer = "ok";
      continue;
    }
    record.answer = `${read.length} edit${read.length === 1 ? "" : "s"}`;
    const failed = await editedBy(work, p, read, befores);
    if (failed) record.not_made = failed;
    else changed.push(id);
  }
  const dropped: { id: string; reason: string }[] = [];
  const again = [...new Set([...changed, ...Object.keys(pending)])].filter((id) =>
    placed.some((p) => p.id === id),
  );
  if (check && kept && again.length) {
    const still = await work
      .timed("look check", () => checkedAgain(work, kept, again))
      .catch(async (err: unknown) => {
        if (err instanceof OffOrigin) await putBack(work, placed, befores, effects, err.message);
        kept.not_checked = [
          ...(kept.not_checked ?? []),
          ...again.map((id) => ({ id, why: reasonOf(err) })),
        ];
        return null;
      });
    for (const id of still ? again : []) {
      const out = still?.get(id) ?? [];
      const record = objectOf(effects[id]);
      if (effects[id] !== undefined) record.after = out.length ? "still wrong" : "right";
      if (!out.length) {
        if (kept.fixes?.[id] && pending[id]) kept.fixes[id].outcome = "fixed";
        continue;
      }
      const p = placed.find((one) => one.id === id);
      dropped.push({
        id,
        reason: `it is still wrong on screen after the look: ${p ? foundText(p, out) : out.map((one) => one.kind).join("; ")}`,
      });
      takenOff(kept, id);
      kept.quiet = kept.quiet.filter((one) => one !== id);
      if (kept.moved) delete kept.moved[id];
    }
  }
  if (kept) {
    kept.pending = {};
    await work.write(
      LAYOUT_FILE,
      JSON.stringify({
        ...before,
        ...kept,
        dropped: [...listOf(before.dropped), ...dropped],
      }),
    );
  }
  for (const { id, reason } of dropped) {
    const record = objectOf(effects[id]);
    record.after = `taken off: ${reason}`;
    effects[id] = record;
  }
  await work.write(LOOKED_FILE, { ...looked, effects, dropped, applied: true });
  if (dropped.length) {
    await dropFromHere(work, dropped);
    await filledGaps(work).catch(() => []);
  } else if (changed.length) await layHere(work);
  return { dropped, effects };
}
