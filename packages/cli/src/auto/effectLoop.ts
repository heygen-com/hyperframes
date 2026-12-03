// One small agent loop per effect: the model is given the facts (its page, the words of its seconds, the frame and the
// head, the style, that the video has its own captions) and one goal, and answers one action a round: edit the page,
// look at it as it plays, done, or skip. Code only measures what is on screen; it never judges what the words mean.
// At most four rounds or a minute an effect, all effects at once. The one gate after: an effect past the frame or over
// more than half the head is taken off, and its seconds filled.
import { join } from "node:path";
import { Refused } from "./refused.js";
import { captionsChosen, captionsIn } from "./captionsChosen.js";
import type { Captions } from "./layoutKept.js";
import { applied, brokenScripts, type Edit, editedPage, editFile } from "./editFit.js";
import { filledGaps } from "./gapFill.js";
import { isObject, type Json, type JsonObject } from "./json.js";
import type { Finding } from "./layoutCheck.js";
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
import { type Bounded, fixedBounds } from "./layoutBounds.js";
import { LayoutWatch } from "./layoutWatch.js";
import { keptLayout } from "./layoutKept.js";
import { madeLive } from "./layout.js";
import { dropFromHere } from "./look.js";
import { filmFrames } from "./filmFrames.js";
import { frameFacts, wholeFacts } from "./lookFacts.js";
import { faceIn } from "./said.js";
import { folderIn } from "./output.js";
import type { Placed } from "./plan.js";
import { type Ask, imagePart } from "./read.js";
import { layHere } from "./steps.js";
import type { Work } from "./work.js";

export const MOST_ROUNDS = 4;
export const LOOP_MS = 60_000;
/** A round is not begun with less time than this left. */
const ROUND_LEAST_MS = 8_000;
/** Looks running at once, each a browser: more only queue. */
const LOOKS_AT_ONCE = 3;
/** Over more than this much of the head, an effect is taken off. */
const HEAD_COVERED = 0.5;
const LOOK_SHOTS = "loop-shots";

/** What the model answers to fill an effect: values for its params, edits to its page, either or both. */
export interface Answer {
  params: JsonObject | null;
  edits: Edit[];
}

type Step = { apply: Answer } | { look: number[] } | { done: true } | { skip: string };
/** One action, with the captions over the effect's seconds when the answer sets them. */
export type Action = Step & { captions?: Captions };

const seconds = (value: number) => String(Math.round(value * 100) / 100);
const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 400);

const editsIn = (list: Json[]): Edit[] =>
  list.map((one, k) => {
    if (!isObject(one) || typeof one.old !== "string" || typeof one.new !== "string")
      throw new Refused(`edit ${k + 1} is not {"old": "...", "new": "..."} with text in both`);
    return { old: one.old, new: one.new };
  });

const ACTIONS = `answer one JSON object: {"params": {...}, "edits": [{"old", "new"}]} (either or both), {"look": [seconds]}, {"done": true} or {"skip": "why"}, any of them with "captions"`;

/** The model's action with the captions it sets; an answer that only sets the captions is done. */
export function actionOf(given: Json): Action {
  const captions = captionsIn(given);
  if (!captions) return stepOf(given);
  const rest: JsonObject = { ...(given as JsonObject) };
  delete rest.captions;
  return { ...(Object.keys(rest).length ? stepOf(rest) : { done: true as const }), captions };
}

/** The model's action, read loosely: SKIP, {"skip": true}, OK, DONE, a bare list of edits all count. */
// fallow-ignore-next-line complexity
function stepOf(given: Json): Action {
  if (typeof given === "string") {
    const word = given.trim();
    if (/^\W*skip\b/i.test(word)) return { skip: word.replace(/^\W*skip\W*/i, "") || "skipped" };
    if (/^\W*(done|ok)\W*$/i.test(word)) return { done: true };
    throw new Refused(ACTIONS);
  }
  if (Array.isArray(given))
    return given.length ? { apply: { params: null, edits: editsIn(given) } } : { done: true };
  if (!isObject(given)) throw new Refused(ACTIONS);
  const skip = given.skip ?? given.SKIP;
  if (skip === true || (typeof skip === "string" && skip.trim()))
    return { skip: typeof skip === "string" ? skip : "skipped" };
  const edits = given.edits ?? given.edit;
  const params = isObject(given.params) ? given.params : null;
  if (Array.isArray(edits) || params) {
    const list = Array.isArray(edits) ? editsIn(edits) : [];
    return list.length || (params && Object.keys(params).length)
      ? { apply: { params, edits: list } }
      : { done: true };
  }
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

/** What the effect's loop decides of the captions, and the rule it decides by. */
export const CAPTIONS_SAID = `The video has its own captions. Over this effect's seconds they are yours to set, in any answer, as "captions": "stay" (where they run now), "low" (at the bottom of the frame) or "off" (none while it plays); code does as you say and moves them no more. Captions never cover the effect's words and are never moved onto the effect: where they would be, set them low, or off when low is on it too. An effect that shows in large type the words being said (a quote, a sentence typed out) has them off; a label of a word or two leaves them on. Set nothing and they stay, unless code finds them over the effect's words.`;

/** The ask of one round: the goal, the facts (the effect's book: handbook, timed words, stills, head, light, its own
 * texts and where they sit in params, style), what has happened so far, and the page as it is now. */
export function loopAsk(
  p: Placed,
  facts: string,
  page: string,
  history: string[] = [],
  left = MOST_ROUNDS,
): string {
  return [
    `This effect ("${p.effect.name}") plays from ${seconds(p.start)} to ${seconds(p.end)} s of the clip, ${seconds(p.end - p.start)} s long; the file's timeline starts at 0 with it.`,
    `Goal: fill this effect so it shows what the speaker says in these seconds, fitted to the person on screen.`,
    facts,
    CAPTIONS_SAID,
    `You work in rounds, one action a round; ${left === 1 ? "this is your last round" : `${left} rounds are left, this one included`}. Answer only one JSON object:
{"params": {...}, "edits": [{"old": "...", "new": "..."}, ...]} : values for the effect's params as its handbook names them (values that follow the face or a hand are set by code from tracking), and/or edits to the file, applied in order, each "old" copied exactly from the file and found there once. Either may be left out. After your first answer you are shown how it plays.
{"look": []} : the film again as it plays now, a frame every half second across the effect with its captions, the person and the effects beside it, and what code measures in each: where each line is and how readable, words on the captions, over the head or past the frame, black frames, how long each line stays against how long it takes to read, the template's own words and pictures still shown.
{"done": true} : it is right as it is now.
{"skip": "why"} : these words cannot carry this effect; it is taken off and its seconds are filled.
Any of these may also carry "captions", as above.`,
    history.length ? `So far:\n${history.join("\n")}` : null,
    `The file${history.length ? ", as it is now (params are applied when it is composed)" : ""}:\n${page}`,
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

/** A look: the effect as the film plays, a frame every half second from just before it to just after, captions, cut-out
 * and the effects beside it in each; what code measures in each frame, across them, and on the page. */
export async function lookedAt(
  work: Work,
  p: Placed,
  _at: number[],
  round: number,
): Promise<{ files: string[]; at: number[]; facts: string }> {
  const dir = work.file(join(LOOK_SHOTS, `${p.id}-${round}`));
  folderIn(work.dir, work.file(LOOK_SHOTS));
  folderIn(work.dir, dir);
  folderIn(work.dir, work.file(SHOTS));
  const clip = await work.clip();
  const kept: Kept = {
    checks: [],
    ...keptLayout(work),
    face_not_checked: [],
    pending: {},
    asks: [],
  };
  // Local work, timed under its own name so it counts as busy, not as waiting on the model; the queue for a browser is not.
  const [frames, checked] = await oneAtATime(() =>
    work.timed(`look frames ${p.id}`, () =>
      Promise.all([
        filmFrames(
          work.state.project,
          [{ id: p.id, start: p.start, end: p.end }],
          clip.seconds,
          dir,
        ),
        checkedNow(work, kept, [p]).catch((err: unknown) => ({ found: [], failed: reasonOf(err) })),
      ]),
    ),
  );
  const seen = frames.get(p.id) ?? [];
  const motion = await work.motion();
  const words = await work.words();
  const step = seen.length > 1 ? (seen[1]?.at ?? 0) - (seen[0]?.at ?? 0) : 0.5;
  const failed = "failed" in checked ? `; part of it could not be measured: ${checked.failed}` : "";
  const whole = wholeFacts(p, seen, words, step);
  const facts = [
    `${measured(p, checked.found)}${failed}.`,
    `The pictures are ${seen.length} frames of the film, one every ${seconds(step)} s from just before it to just after it. What code read in each (px of the frame; contrast 4.5:1 reads well, under 3:1 is hard):`,
    ...seen.map((one, k) =>
      frameFacts(p, one, k, faceIn(motion, clip, one.at - 0.25, one.at + 0.25)),
    ),
    whole.length ? `Across its frames: ${whole.join("; ")}.` : null,
  ]
    .filter(Boolean)
    .join("\n");
  return { files: seen.map((one) => one.file), at: seen.map((one) => one.at), facts };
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
  book: { text: string; image: string | null },
  ask: (ask: Ask, withinMs: number) => Promise<Action>,
  apply: (answer: Answer) => Promise<string | null>,
  first: { action: string; result: string },
  started: number,
  lookFirst: boolean,
): Promise<Looped> {
  const out: Looped = { id: p.id, rounds: [first], ended: "rounds" };
  const history = [`Round 1: ${first.action}; ${first.result}.`];
  let pictures: string[] = [];
  let latest = "";
  let round = 1;
  const look = async (at: number[], why: string) => {
    const seen = await lookedAt(work, p, at, round).catch((err: unknown) => ({
      files: [],
      at: [],
      facts: `the look failed: ${reasonOf(err)}`,
    }));
    pictures = seen.files;
    latest = seen.facts;
    return `${why} (what it showed is below, with the frames)`;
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
      {
        text: loopAsk(
          p,
          book.text,
          page,
          latest ? [...history, `What the film shows now:\n${latest}`] : history,
          MOST_ROUNDS - round + 1,
        ),
      },
      ...(await Promise.all([...(book.image ? [book.image] : []), ...pictures].map(imagePart))),
    ];
    let action: Action;
    try {
      action = await ask({ job: "fit", parts }, left);
    } catch (err) {
      out.rounds.push({ action: "no answer", result: reasonOf(err) });
      out.ended = "failed";
      break;
    }
    if (action.captions && !("skip" in action)) {
      const set = await captionsChosen(work, p.id, action.captions).catch(() => false);
      if (set) await layHere(work);
      history.push(`Round ${round}: you set the captions ${action.captions}.`);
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
    const failed = await apply(action.apply);
    const what = answered(action.apply);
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

/** An answer said back in the history. */
export const answered = (answer: Answer): string => {
  const params = answer.params ? Object.keys(answer.params) : [];
  const n = answer.edits.length;
  return [
    params.length ? `you set ${params.join(", ")}` : null,
    n ? `you made ${n} edit${n === 1 ? "" : "s"}` : null,
  ]
    .filter(Boolean)
    .join(" and ");
};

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

/** The one gate after every loop. First the code fixes, as each effect once had them while it went live: words over
 * its own words moved or made smaller and its own fonts given back, captions under its words moved high then low,
 * words the person covers moved off the head (or hidden when covered less), each looked at again (no model is asked).
 * Then captions under an effect's words move off them, and words past their box or blocks past the frame are put
 * right in code, the last step. What is still past the frame, over more than half the head, more than half behind
 * the person, or on screen too short a time to read comes off and its seconds are filled. */
export async function lastGate(work: Work): Promise<{ id: string; reason: string }[]> {
  const live = await placedNow(work);
  if (live.length) {
    const watch = new LayoutWatch(work, null);
    watch.look(live.map((p) => p.id));
    await work.timed("code fixes", () => watch.done());
  }
  // Read after the watch has saved, so its rules, moved captions and quiet effects are what the gate builds on.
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
    const head = found.find(
      (one) =>
        one.id === p.id &&
        // Over more than half the head, or words still more than half behind the person after code moved them.
        ((one.code === "face" && (one.fraction ?? 0) > HEAD_COVERED) || one.code === "covered"),
    );
    const why = boundsWhy(bounded, p.id, head ? measured(p, [head]) : null);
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
    dropped.push(...(await fillsGated(work, kept, placed)));
  } else if (over.length || fixed.length) await layHere(work);
  return dropped;
}

/** Why an effect comes off after code put its bounds right, or null when it stays. */
function boundsWhy(bounded: Bounded, id: string, head: string | null): string | null {
  const out = bounded.out.get(id);
  const crowded = bounded.crowded.get(id);
  const brief = bounded.brief.get(id);
  if (out)
    return crowded
      ? `"${out.text}" is ${out.px} px past the frame, and moving it in puts ${crowded}`
      : `"${out.text}" is still ${out.px} px past the frame after code moved it in and made it smaller`;
  if (head) return head;
  return brief !== undefined ? `its words are on screen only ${brief} s, too short to read` : null;
}

/** What filled the gaps passes the same last step: put right in code, or taken off, its seconds left as they are. */
async function fillsGated(
  work: Work,
  kept: Kept,
  before: Placed[],
): Promise<{ id: string; reason: string }[]> {
  const fills = (await placedNow(work)).filter((p) => !before.some((one) => one.id === p.id));
  if (!fills.length) return [];
  const bounded = await work.timed("bounds", () => fixedBounds(work.state.project, fills));
  const off = fills.flatMap((p) => {
    const why = boundsWhy(bounded, p.id, null);
    return why ? [{ id: p.id, reason: `on screen, ${why}` }] : [];
  });
  for (const { id } of off) takenOff(kept, id);
  const fixed = [...bounded.rules.keys()].filter((id) => !off.some((one) => one.id === id));
  for (const id of fixed)
    kept.styled[id] = [...new Set([...(kept.styled[id] ?? []), ...(bounded.rules.get(id) ?? [])])];
  kept.bounds = { ...kept.bounds, ...Object.fromEntries(bounded.rules) };
  kept.dropped = [...(kept.dropped ?? []), ...off];
  await saved(work, kept);
  await restyled(work, fills, fixed);
  if (off.length) await dropFromHere(work, off);
  else if (fixed.length) await layHere(work);
  return off;
}
