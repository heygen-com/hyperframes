// The editor's review: once the film is whole (gaps filled, real cut-outs in, captions laid), the model watches every
// effect as the viewer sees it, a frame every half second with what is around it, and answers for each: keep it, fix it,
// or drop it, and whether the captions show under it. Code does what it says and shows it what changed once more; that
// second look is the last word, and code moves nothing on screen after it.
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { defaultsOf } from "./defaults.js";
import { editedPage, wordsSaid } from "./editFit.js";
import { actionOf, type Answer } from "./effectLoop.js";
import { appliedAnswer } from "./fitApply.js";
import { sampleTexts, anyWords } from "./fit.js";
import { filledGaps, flooredGaps } from "./gapFill.js";
import { isObject, type Json, type JsonObject, listOf, objectOf } from "./json.js";
import { CAPTIONS_REVIEW } from "./layout.js";
import { dropFromHere } from "./look.js";
import { folderIn } from "./output.js";
import { pageTexts } from "./pageText.js";
import type { Placed } from "./plan.js";
import { type Ask, imagePart } from "./read.js";
import { filmFramesAll, type Seen } from "./reviewFrames.js";
import { faceIn, faceSaid } from "./said.js";
import { SAID_SHOWN } from "./saidShown.js";
import { editContextOf, layHere } from "./steps.js";
import type { Word } from "./words.js";
import type { Work } from "./work.js";

export const REVIEW_FILE = "review.json";
const SHOTS = "review-shots";
/** Under this mean light (of 255) a frame is black. */
const BLACK = 16;
/** Under this contrast a line is hard to read. */
const READABLE = 3;
/** A viewer reads about this many words a second. */
const WORDS_A_SECOND = 3;

export type Verdict =
  | { keep: true; captions: Captions }
  | { fix: Answer; captions: Captions }
  | { drop: string };
type Captions = "show" | "give way" | null;

export type Ask1 = (ask: Ask, label: string) => Promise<Verdict>;

const seconds = (v: number) => String(Math.round(v * 100) / 100);
const plain = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 400);

/** The model's answer read loosely: keep / ok / done, drop / skip, or values and edits; and the captions' word. */
export function verdictOf(given: Json): Verdict {
  const captionsOf = (o: JsonObject): Captions => {
    const c = typeof o.captions === "string" ? o.captions.toLowerCase() : "";
    return /show|on|keep/.test(c) ? "show" : /way|off|hide/.test(c) ? "give way" : null;
  };
  if (isObject(given)) {
    const drop = given.drop ?? given.DROP;
    if (drop === true || (typeof drop === "string" && drop.trim()))
      return { drop: typeof drop === "string" ? drop : "dropped" };
    const rest = Object.keys(given).filter((k) => k !== "captions");
    if (given.keep === true || (!rest.length && captionsOf(given)))
      return { keep: true, captions: captionsOf(given) };
  }
  const action = actionOf(given);
  const captions = isObject(given) ? captionsOf(given) : null;
  if ("skip" in action) return { drop: action.skip };
  if ("apply" in action) return { fix: action.apply, captions };
  return { keep: true, captions };
}

/** What the template shows of its own: its sample words and its picture files. */
function ownOf(template: string): { words: string[]; pictures: string[] } {
  const words = [
    ...sampleTexts(defaultsOf(template) ?? {}, anyWords).map(([, text]) => text),
    ...pageTexts(template).map((one) => one.text),
  ]
    .map(plain)
    .filter((one) => one.length >= 4);
  const pictures = [...template.matchAll(/[\w.-]+\.(?:png|jpe?g|svg|webp|gif)/gi)].map((m) =>
    m[0].toLowerCase(),
  );
  return { words: [...new Set(words)], pictures: [...new Set(pictures)] };
}

const over = (a: { x: number; y: number; w: number; h: number }, b: typeof a) =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

/** One frame said as facts: where it is, what the effect shows and how readable, the captions, what overlaps what. */
// fallow-ignore-next-line complexity
function frameFacts(
  p: Placed,
  one: Seen,
  k: number,
  head: [number, number, number, number] | null,
): string {
  const when =
    one.at < p.start
      ? `${seconds(p.start - one.at)} s before it starts`
      : one.at >= p.end
        ? `${seconds(one.at - p.end)} s after it ends`
        : `${seconds(one.at - p.start)} s into it`;
  const out: string[] = [];
  if (one.light < BLACK) out.push(`THE PICTURE IS BLACK (light ${one.light} of 255)`);
  const face = head && {
    x: head[0] * one.width,
    y: head[1] * one.height,
    w: (head[2] - head[0]) * one.width,
    h: (head[3] - head[1]) * one.height,
  };
  for (const [n, line] of one.lines.entries()) {
    const notes: string[] = [
      `at x ${line.x}, y ${line.y}, ${line.w}x${line.h} px, ${line.size} px type`,
    ];
    const c = one.contrast[n] ?? 0;
    notes.push(`contrast ${c}:1${c < READABLE ? " (hard to read)" : ""}`);
    if (line.colour[3] < 0.9) notes.push(`${Math.round((1 - line.colour[3]) * 100)}% see-through`);
    const past = [
      line.x < -2 ? `${-line.x} px past the left` : null,
      line.y < -2 ? `${-line.y} px past the top` : null,
      line.x + line.w > one.width + 2 ? `${line.x + line.w - one.width} px past the right` : null,
      line.y + line.h > one.height + 2
        ? `${line.y + line.h - one.height} px past the bottom`
        : null,
    ].filter(Boolean);
    if (past.length) notes.push(past.join(", "));
    if (face) {
      const covered = over(line, face) / Math.max(1, face.w * face.h);
      if (covered > 0.05) notes.push(`over ${Math.round(covered * 100)}% of the head`);
    }
    const onCaption = one.captions.find((cap) => over(line, cap) > 0.1 * line.w * line.h);
    if (onCaption) notes.push(`lies on the captions "${onCaption.text.slice(0, 60)}"`);
    out.push(`"${line.text.slice(0, 120)}" (${notes.join("; ")})`);
  }
  if (one.pictures.length) out.push(`pictures: ${one.pictures.join(", ")}`);
  if (one.at >= p.start && one.at < p.end && !one.lines.length && !one.pictures.length)
    out.push("the effect shows no words and no picture");
  const captions = one.captions.map((c) => c.text).join(" / ");
  out.push(captions ? `captions: "${captions.slice(0, 100)}"` : "no captions");
  return `Frame ${k + 1}, ${seconds(one.at)} s of the clip (${when}): ${out.join("; ")}.`;
}

/** Across the frames: how long each line stays against how long it takes to read, words left from the template, and
 * whether the effect shows what is said at all. */
function wholeFacts(p: Placed, seen: Seen[], words: Word[], step: number): string[] {
  const own = ownOf(p.effect.template);
  const said = plain(
    words
      .filter((w) => w.end > p.start && w.start < p.end)
      .map((w) => w.text)
      .join(" "),
  );
  const inside = seen.filter((one) => one.at >= p.start && one.at < p.end);
  const lasting = new Map<string, number>();
  for (const one of inside)
    for (const line of new Set(one.lines.map((l) => l.text)))
      lasting.set(line, (lasting.get(line) ?? 0) + 1);
  const out: string[] = [];
  for (const [text, n] of lasting) {
    const count = text.split(/\s+/).length;
    const shown = n * step;
    if (count >= 3 && shown < count / WORDS_A_SECOND)
      out.push(
        `"${text.slice(0, 80)}" (${count} words) is on screen about ${seconds(shown)} s; reading it takes about ${seconds(count / WORDS_A_SECOND)} s`,
      );
  }
  const left = [...lasting.keys()].filter((text) => {
    const t = plain(text);
    return own.words.some(
      (w) => (t.includes(w) || (t.length >= 4 && w.includes(t))) && !said.includes(w),
    );
  });
  if (left.length)
    out.push(
      `words of the template's own sample, never said: ${left.map((t) => `"${t.slice(0, 60)}"`).join(", ")}`,
    );
  const pictures = [...new Set(inside.flatMap((one) => one.pictures))].filter((name) =>
    own.pictures.includes(name.toLowerCase()),
  );
  if (pictures.length) out.push(`pictures of the template's own sample: ${pictures.join(", ")}`);
  if (inside.length && inside.every((one) => !one.lines.length && !one.pictures.length))
    out.push("in no frame does the effect show any words or picture");
  const black = inside.filter((one) => one.light < BLACK).length;
  if (black) out.push(`${black} of its ${inside.length} frames are black`);
  return out;
}

/** Whether the effect shows the words being said in most of its frames: only then may the captions give way. */
export function showsSaid(p: Placed, seen: Seen[], words: Word[]): boolean {
  const said = new Set(
    plain(
      words
        .filter((w) => w.end > p.start && w.start < p.end)
        .map((w) => w.text)
        .join(" "),
    ).split(" "),
  );
  const inside = seen.filter((one) => one.at >= p.start && one.at < p.end);
  if (!inside.length || !said.size) return false;
  const showing = inside.filter((one) => {
    const on = plain(one.lines.map((l) => l.text).join(" "))
      .split(" ")
      .filter(Boolean);
    return on.filter((w) => said.has(w)).length >= Math.min(2, said.size);
  });
  return showing.length * 2 >= inside.length;
}

const GOAL = `You are the editor of this film and answer for how it looks to the viewer. Every second of it the viewer must be able to read what is on screen and understand it at once; an effect never covers the face, never repeats in the same moment what the captions already say, never shows a template's own sample words or pictures, and never leaves the picture black or empty. An effect the viewer cannot read or understand in the time it is on screen is better gone: drop it.`;

function reviewText(
  p: Placed,
  facts: { frames: string[]; whole: string[]; words: string; face: string; style: string | null },
  captionsNow: "show" | "give way",
  page: string,
  last: boolean,
): string {
  return [
    GOAL,
    `This is the effect "${p.effect.name}" (${p.id}), on screen from ${seconds(p.start)} to ${seconds(p.end)} s of the clip (${seconds(p.end - p.start)} s). The pictures are the finished film, in order, one every half second from just before it starts to just after it ends, with the captions, the person and the effects beside it as the viewer sees them.`,
    `What is said (seconds from the effect's start):\n${facts.words}`,
    facts.face,
    facts.style,
    `What code measured in each frame (px of the frame; contrast 4.5:1 reads well, under 3:1 is hard):\n${facts.frames.join("\n")}`,
    facts.whole.length ? `Across its frames:\n- ${facts.whole.join("\n- ")}` : null,
    `During it the captions now ${captionsNow === "show" ? "show" : "give way to it"}.`,
    last
      ? `This is your last look: after your answer nothing on screen is changed again, so fix only what you are sure of, and drop it if it still cannot be read and understood.`
      : `You will see the film again after your answer.`,
    `Answer only one JSON object:
{"keep": true} : it is right as it is.
{"params": {...}, "edits": [{"old": "...", "new": "..."}, ...]} : fix it. Values for its params as its page names them, and/or edits to the file below, applied in order, each "old" copied exactly from the file and found there once. Times in the file count from the effect's own start at 0, not from the clip's.
{"drop": "why"} : take it off; the captions show again in its seconds.
Any of the first two may also carry "captions": "show" or "give way" to say whether the captions run during it; give way only when the effect itself shows what is said, readable, the whole time.`,
    `The file:\n${page}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

interface Captioned {
  on: string[];
  off: string[];
}

async function captionsNow(work: Work): Promise<Captioned> {
  const kept = work.has(CAPTIONS_REVIEW) ? objectOf(await work.json(CAPTIONS_REVIEW)) : {};
  return { on: listOf(kept.on).map(String), off: listOf(kept.off).map(String) };
}

// The answers come in side by side: the captions' list is written one at a time.
let captioning: Promise<unknown> = Promise.resolve();
function setCaptions(work: Work, id: string, to: "show" | "give way"): Promise<void> {
  const next = captioning.then(() => setCaptionsNow(work, id, to));
  captioning = next.catch(() => undefined);
  return next;
}

async function setCaptionsNow(work: Work, id: string, to: "show" | "give way"): Promise<void> {
  const now = await captionsNow(work);
  const on = now.on.filter((one) => one !== id);
  const off = now.off.filter((one) => one !== id);
  (to === "show" ? on : off).push(id);
  await work.write(CAPTIONS_REVIEW, { on, off });
}

interface Record1 {
  id: string;
  effect: string;
  pass: number;
  answer: string;
  result: string;
  captions?: string;
}

/** One pass of the review over the effects given: frames, facts, one ask each, the answers made. */
// fallow-ignore-next-line complexity
async function pass(
  work: Work,
  ps: Placed[],
  ask: Ask1,
  n: number,
  last: boolean,
): Promise<{ fixed: string[]; dropped: { id: string; reason: string }[]; records: Record1[] }> {
  const clip = await work.clip();
  const words = await work.words();
  const motion = await work.motion();
  const context = await editContextOf(work);
  const dir = work.file(join(SHOTS, String(n)));
  await rm(dir, { recursive: true, force: true });
  folderIn(work.dir, work.file(SHOTS));
  folderIn(work.dir, dir);
  const frames = await work.timed(`review frames ${n}`, () =>
    filmFramesAll(
      work.state.project,
      ps.map((p) => ({ id: p.id, start: p.start, end: p.end })),
      clip.seconds,
      dir,
    ),
  );
  // The captions give way only where the frames show the effect saying what is said: measured, not read in its page.
  const { live } = await layHere(work);
  const caps = await captionsNow(work);
  let recaptioned = false;
  for (const p of ps) {
    const seen = frames.get(p.id) ?? [];
    const noted = live
      .find((one) => one.p.id === p.id)
      ?.notes.some((x) => x.startsWith(SAID_SHOWN));
    const away = (noted || caps.off.includes(p.id)) && !caps.on.includes(p.id);
    if (away && !showsSaid(p, seen, words)) {
      await setCaptions(work, p.id, "show");
      recaptioned = true;
    }
  }
  if (recaptioned) {
    await layHere(work);
    // The frames are read again where the captions came back, so the model sees them as they are.
    const again = await filmFramesAll(
      work.state.project,
      ps.map((p) => ({ id: p.id, start: p.start, end: p.end })),
      clip.seconds,
      dir,
    );
    for (const [id, seen] of again) frames.set(id, seen);
  }
  const after = await captionsNow(work);
  const liveNow = (await layHere(work)).live;
  const records: Record1[] = [];
  const fixed: string[] = [];
  const dropped: { id: string; reason: string }[] = [];
  await Promise.all(
    ps.map(async (p) => {
      const seen = frames.get(p.id) ?? [];
      if (!seen.length) return;
      const step = seen.length > 1 ? (seen[1]?.at ?? 0) - (seen[0]?.at ?? 0) : 0.5;
      const ctx = await context(p);
      const frameFactsAll = seen.map((one, k) =>
        frameFacts(p, one, k, faceIn(motion, clip, one.at - 0.25, one.at + 0.25)),
      );
      const noted = liveNow
        .find((one) => one.p.id === p.id)
        ?.notes.some((x) => x.startsWith(SAID_SHOWN));
      const away = (noted || after.off.includes(p.id)) && !after.on.includes(p.id);
      const text = reviewText(
        p,
        {
          frames: frameFactsAll,
          whole: wholeFacts(p, seen, words, step),
          words: wordsSaid(words, p),
          face: faceSaid(faceIn(motion, clip, p.start, p.end)),
          style: ctx.style,
        },
        away ? "give way" : "show",
        await editedPage(work, p),
        last,
      );
      const one: Ask = {
        job: "fit",
        parts: [{ text }, ...(await Promise.all(seen.map((s) => imagePart(s.file))))],
      };
      await work.write(`review-ask-${n}-${p.id}.json`, JSON.stringify(one));
      const record: Record1 = { id: p.id, effect: p.effect.id, pass: n, answer: "", result: "" };
      records.push(record);
      let verdict: Verdict;
      try {
        verdict = await ask(one, `review ${p.id}`);
      } catch (err) {
        record.answer = "no answer";
        record.result = reasonOf(err);
        return;
      }
      if ("drop" in verdict) {
        record.answer = `drop: ${verdict.drop}`;
        dropped.push({ id: p.id, reason: `the editor dropped it: ${verdict.drop}` });
        return;
      }
      if (verdict.captions) {
        await setCaptions(work, p.id, verdict.captions);
        record.captions = verdict.captions;
      }
      if ("keep" in verdict) {
        record.answer = "keep";
        return;
      }
      const params = verdict.fix.params ? Object.keys(verdict.fix.params).length : 0;
      record.answer = `fix: ${params} values, ${verdict.fix.edits.length} edits`;
      const failed = await appliedAnswer(work, p, verdict.fix);
      record.result = failed ? `not made: ${failed}` : "made";
      if (!failed) fixed.push(p.id);
    }),
  );
  return { fixed, dropped, records };
}

/** The review: two looks at most, the second only at what the first changed or added; nothing moves after it. */
export async function reviewFilm(work: Work, ask: Ask1): Promise<Record1[]> {
  // The film is made whole first: a video left thin gets its titles back before it is watched, never after.
  await flooredGaps(work).catch(() => []);
  const before = (await layHere(work)).live.map((one) => one.p);
  if (!before.length) return [];
  const first = await pass(work, before, ask, 1, false);
  if (first.dropped.length) {
    await dropFromHere(work, first.dropped);
    await filledGaps(work).catch(() => []);
  }
  await layHere(work);
  const now = (await layHere(work)).live.map((one) => one.p);
  const added = now.filter((p) => !before.some((one) => one.id === p.id));
  const again = now.filter((p) => first.fixed.includes(p.id) || added.includes(p));
  const second = again.length ? await pass(work, again, ask, 2, true) : null;
  if (second?.dropped.length) await dropFromHere(work, second.dropped);
  await layHere(work);
  const records = [...first.records, ...(second?.records ?? [])];
  await work.write(
    REVIEW_FILE,
    JSON.stringify({ records, dropped: [...first.dropped, ...(second?.dropped ?? [])] }),
  );
  return records;
}
