// One small agent loop per effect: the model is given the facts (its page, the words of its seconds, the frame and the
// head, the style, that the video has its own captions) and one goal, and answers one action a round: edit the page,
// look at it as it plays, done, or skip. Code only measures what is on screen; it never judges what the words mean.
// At most four rounds or a minute an effect, all effects at once. The one gate after: an effect past the frame or over
// more than half the head is taken off, and its seconds filled.
import { join } from "node:path";
import { Refused } from "./refused.js";
import {
  applied,
  brokenScripts,
  type Edit,
  type EditContext,
  editedPage,
  editFile,
} from "./editFit.js";
import { filledGaps } from "./gapFill.js";
import { isObject, type Json } from "./json.js";
import { type Finding, heldAt } from "./layoutCheck.js";
import { takenOff } from "./layoutCode.js";
import {
  byEffect,
  captionsAway,
  checkedNow,
  type Kept,
  placedNow,
  restyled,
  saved,
  SHOTS,
} from "./layoutFix.js";
import { fixedBounds } from "./layoutBounds.js";
import { keptLayout } from "./layoutKept.js";
import { madeLive } from "./layout.js";
import { dropFromHere } from "./look.js";
import { lookFrames } from "./lookFrames.js";
import { folderIn } from "./output.js";
import type { Placed } from "./plan.js";
import { type Ask, imagePart } from "./read.js";
import { layHere } from "./steps.js";
import type { Work } from "./work.js";

export const MOST_ROUNDS = 4;
export const LOOP_MS = 60_000;
/** A round is not begun with less time than this left. */
const ROUND_LEAST_MS = 8_000;
const MOST_LOOKED = 3;
/** Looks running at once, each a browser: more only queue. */
const LOOKS_AT_ONCE = 3;
/** Over more than this much of the head, an effect is taken off. */
const HEAD_COVERED = 0.5;
const LOOK_SHOTS = "loop-shots";

export type Action = { edit: Edit[] } | { look: number[] } | { done: true } | { skip: string };

const seconds = (value: number) => String(Math.round(value * 100) / 100);
const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 400);

const editsIn = (list: Json[]): Edit[] =>
  list.map((one, k) => {
    if (!isObject(one) || typeof one.old !== "string" || typeof one.new !== "string")
      throw new Refused(`edit ${k + 1} is not {"old": "...", "new": "..."} with text in both`);
    return { old: one.old, new: one.new };
  });

const ACTIONS = `answer one JSON object: {"edit": [{"old", "new"}]}, {"look": [seconds]}, {"done": true} or {"skip": "why"}`;

/** The model's action, read loosely: SKIP, {"skip": true}, OK, DONE, a bare list of edits all count. */
// fallow-ignore-next-line complexity
export function actionOf(given: Json): Action {
  if (typeof given === "string") {
    const word = given.trim();
    if (/^\W*skip\b/i.test(word)) return { skip: word.replace(/^\W*skip\W*/i, "") || "skipped" };
    if (/^\W*(done|ok)\W*$/i.test(word)) return { done: true };
    throw new Refused(ACTIONS);
  }
  if (Array.isArray(given)) return given.length ? { edit: editsIn(given) } : { done: true };
  if (!isObject(given)) throw new Refused(ACTIONS);
  const skip = given.skip ?? given.SKIP;
  if (skip === true || (typeof skip === "string" && skip.trim()))
    return { skip: typeof skip === "string" ? skip : "skipped" };
  const edits = given.edit ?? given.edits;
  if (Array.isArray(edits)) return edits.length ? { edit: editsIn(edits) } : { done: true };
  const look = given.look;
  if (Array.isArray(look) || typeof look === "number" || look === true) {
    const at = (Array.isArray(look) ? look : typeof look === "number" ? [look] : [])
      .map(Number)
      .filter((t) => Number.isFinite(t));
    return { look: at };
  }
  if (given.done === true || given.ok === true || given.action === "done") return { done: true };
  if (typeof given.action === "string")
    return actionOf({ [given.action]: given[given.action] ?? true });
  throw new Refused(ACTIONS);
}

/** The ask of one round: the goal, the facts, what has happened so far, and the page as it is now. */
export function loopAsk(
  p: Placed,
  context: EditContext,
  page: string,
  history: string[] = [],
  left = MOST_ROUNDS,
): string {
  return [
    `This effect ("${p.effect.name}") plays from ${seconds(p.start)} to ${seconds(p.end)} s of the clip, ${seconds(p.end - p.start)} s long; the file's timeline starts at 0 with it.`,
    `Goal: edit this file so the effect shows what the speaker says in these seconds.`,
    `What is said (seconds from the effect's start):\n${context.words}`,
    `The frame is ${context.frame.width}x${context.frame.height} px. ${context.face}`,
    context.style,
    `The video has its own captions.`,
    `You work in rounds, one action a round; ${left === 1 ? "this is your last round" : `${left} rounds are left, this one included`}. Answer only one JSON object:
{"edit": [{"old": "...", "new": "..."}]} : edits to the file, applied in order, each "old" copied exactly from the file and found there once. After your first edit you are shown how it plays.
{"look": [seconds, ...]} : frames at these seconds from the effect's start (at most ${MOST_LOOKED}; [] lets code choose the moments its words show), as the film shows them with its captions, and what code measures in them: text past the frame or past its box, in px; words over words; how much of the head it covers.
{"done": true} : it is right as the file is now.
{"skip": "why"} : these words cannot carry this effect; it is taken off and its seconds are filled.`,
    history.length ? `So far:\n${history.join("\n")}` : null,
    `The file${history.length ? ", as it is now" : ""}:\n${page}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** What code measured, said as facts. */
export function measured(p: Placed, found: Finding[]): string {
  const lines = found
    .filter((one) => one.id === p.id && one.code !== "sample" && one.code !== "unsaid")
    .map((one) => {
      const at = `at ${seconds(Math.max(0, one.at - p.start))} s`;
      const text = one.text ? `"${one.text.slice(0, 80)}" ` : "";
      if (one.code === "occluded")
        return `${text}is ${Math.round((one.fraction ?? 0) * 100)}% behind the person (${at})`;
      if (one.code === "over_captions") return `${text}sits where the captions run (${at})`;
      if (one.code === "blank") return `it shows nothing (${at})`;
      const over = one.over
        ? ` (${Object.entries(one.over)
            .map(([side, by]) => `${by} px past the ${side}${one.frame ? " of the frame" : ""}`)
            .join(", ")})`
        : "";
      return `${text}${one.kind}${over} (${at})`;
    });
  return lines.length ? lines.join("; ") : "nothing measured out of place";
}

// The looks of all effects share a few browsers.
let looking = 0;
const queued: (() => void)[] = [];
async function oneAtATime<T>(make: () => Promise<T>): Promise<T> {
  if (looking >= LOOKS_AT_ONCE) await new Promise<void>((go) => queued.push(go));
  looking += 1;
  try {
    return await make();
  } finally {
    looking -= 1;
    queued.shift()?.();
  }
}

/** A look: frames at the seconds asked (from the effect's start), or where its words show, and what code measures. */
export async function lookedAt(
  work: Work,
  p: Placed,
  at: number[],
  round: number,
): Promise<{ files: string[]; at: number[]; facts: string }> {
  const dir = work.file(join(LOOK_SHOTS, `${p.id}-${round}`));
  folderIn(work.dir, work.file(LOOK_SHOTS));
  folderIn(work.dir, dir);
  folderIn(work.dir, work.file(SHOTS));
  const times = at
    .slice(0, MOST_LOOKED)
    .map((t) => Math.min(p.end - 0.05, Math.max(p.start + 0.05, p.start + t)));
  const kept: Kept = {
    checks: [],
    ...keptLayout(work),
    face_not_checked: [],
    pending: {},
    asks: [],
  };
  const [frames, checked] = await oneAtATime(() =>
    Promise.all([
      lookFrames(
        work.state.project,
        [
          {
            id: p.id,
            start: p.start,
            end: p.end,
            otherwise: heldAt(p),
            ...(times.length ? { at: times } : {}),
          },
        ],
        dir,
      ),
      checkedNow(work, kept, [p]).catch((err: unknown) => ({ found: [], failed: reasonOf(err) })),
    ]),
  );
  const framed = frames.find((one) => one.id === p.id);
  const failed = "failed" in checked ? `; it could not be measured: ${checked.failed}` : "";
  return {
    files: framed?.files ?? [],
    at: framed?.at ?? [],
    facts: `${measured(p, checked.found)}${failed}`,
  };
}

export interface Looped {
  id: string;
  rounds: { action: string; result: string }[];
  ended: "done" | "skip" | "rounds" | "time" | "failed";
}

/** The rounds after the first edit is placed: an effect live on the timeline, looked at, edited, until done. */
export async function loopOn(
  work: Work,
  p: Placed,
  context: EditContext,
  ask: (ask: Ask, withinMs: number) => Promise<Action>,
  first: { action: string; result: string },
  started: number,
  lookFirst: boolean,
): Promise<Looped> {
  const out: Looped = { id: p.id, rounds: [first], ended: "rounds" };
  const history = [`Round 1: ${first.action}; ${first.result}.`];
  let pictures: string[] = [];
  let round = 1;
  const look = async (at: number[], why: string) => {
    const seen = await lookedAt(work, p, at, round).catch((err: unknown) => ({
      files: [],
      at: [],
      facts: `the look failed: ${reasonOf(err)}`,
    }));
    pictures = seen.files;
    const moments = seen.at.map((t) => `${seconds(Math.max(0, t - p.start))} s`).join(", ");
    return `${why} at ${moments || "no moment"}: ${seen.facts}${seen.files.length ? "; the pictures are these frames" : ""}`;
  };
  if (lookFirst) {
    const seen = await look([], "code looked at it");
    history[0] = `${history[0]} Then ${seen}.`;
    out.rounds[0] = { ...first, result: `${first.result}; ${seen}` };
  }
  while (round < MOST_ROUNDS) {
    const left = LOOP_MS - (Date.now() - started);
    if (left < ROUND_LEAST_MS) {
      out.ended = "time";
      break;
    }
    round += 1;
    const page = await editedPage(work, p);
    const parts: Ask["parts"] = [
      { text: loopAsk(p, context, page, history, MOST_ROUNDS - round + 1) },
      ...(await Promise.all(pictures.map(imagePart))),
    ];
    let action: Action;
    try {
      action = await ask({ job: "fit", parts }, left);
    } catch (err) {
      out.rounds.push({ action: "no answer", result: reasonOf(err) });
      out.ended = "failed";
      break;
    }
    if ("done" in action) {
      out.rounds.push({ action: "done", result: "" });
      out.ended = "done";
      break;
    }
    if ("skip" in action) {
      out.rounds.push({ action: "skip", result: action.skip });
      out.ended = "skip";
      break;
    }
    if ("look" in action) {
      const seen = await look(action.look, "you looked");
      out.rounds.push({ action: `look ${action.look.join(", ")}`, result: seen });
      history.push(`Round ${round}: ${seen}.`);
      continue;
    }
    pictures = [];
    const failed = await editedBy(work, p, action.edit);
    const what = `you made ${action.edit.length} edit${action.edit.length === 1 ? "" : "s"}`;
    if (failed) {
      out.rounds.push({ action: what, result: `not made: ${failed}` });
      history.push(
        `Round ${round}: ${what}, which could not be made: ${failed}. The file is as it was.`,
      );
      continue;
    }
    const seen = round < MOST_ROUNDS ? await look([], "code looked at it") : "made";
    out.rounds.push({ action: what, result: seen });
    history.push(`Round ${round}: ${what}; ${seen}.`);
  }
  return out;
}

/** Edits made to the effect's page as it is now, and the effect made live again; a page they do not apply to stays. */
export async function editedBy(work: Work, p: Placed, edits: Edit[]): Promise<string | null> {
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
  try {
    await madeLive(p, work);
    return null;
  } catch (err) {
    await work.write(editFile(p.id), before);
    await madeLive(p, work).catch(() => undefined);
    return reasonOf(err);
  }
}

/** The one gate after every loop: past the frame, or over more than half the head, comes off and its seconds are
 * filled. Captions under an effect's words move off them, as before. */
export async function lastGate(work: Work): Promise<{ id: string; reason: string }[]> {
  const kept: Kept = {
    checks: [],
    ...keptLayout(work),
    face_not_checked: [],
    pending: {},
    asks: [],
  };
  folderIn(work.dir, work.file(SHOTS));
  const placed = await placedNow(work);
  if (!placed.length) return [];
  const { found } = await checkedNow(work, kept, placed);
  const over = [...byEffect(found, "over_captions").keys()];
  if (over.length) await captionsAway(work, kept, placed, over);
  // Words past their box or blocks past the frame are put right in code, the last step for every effect.
  const bounded = await work.timed("bounds", () => fixedBounds(work.state.project, placed));
  const dropped: { id: string; reason: string }[] = [];
  for (const p of placed) {
    const out = bounded.out.get(p.id);
    const head = found.find(
      (one) => one.id === p.id && one.code === "face" && (one.fraction ?? 0) > HEAD_COVERED,
    );
    const why = out
      ? `"${out.text}" is still ${out.px} px past the frame after code moved it in and made it smaller`
      : head
        ? measured(p, [head])
        : null;
    if (!why) continue;
    dropped.push({ id: p.id, reason: `on screen, ${why}` });
    takenOff(kept, p.id);
    kept.quiet = kept.quiet.filter((one) => one !== p.id);
    if (kept.moved) delete kept.moved[p.id];
  }
  const fixed = [...bounded.rules.keys()].filter((id) => !dropped.some((one) => one.id === id));
  for (const id of fixed)
    kept.styled[id] = [...new Set([...(kept.styled[id] ?? []), ...(bounded.rules.get(id) ?? [])])];
  kept.bounds = Object.fromEntries(bounded.rules);
  kept.dropped = dropped;
  await saved(work, kept);
  await restyled(work, placed, fixed);
  if (dropped.length) {
    await dropFromHere(work, dropped);
    await filledGaps(work).catch(() => []);
  } else if (over.length || fixed.length) await layHere(work);
  return dropped;
}
