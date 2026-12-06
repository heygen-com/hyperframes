// What code measures in the frames of one effect as the film plays, said as facts for the model: where each line is, how
// readable it is, what it lies on, how long it stays against how long it takes to read, black frames, and what is still
// the template's own. Code only measures; what the frames mean is the model's to judge.
import { defaultsOf } from "./defaults.js";
import { anyWords, sampleTexts } from "./fit.js";
import { READ_LEAST } from "./layoutBounds.js";
import { pageTexts } from "./pageText.js";
import type { Placed } from "./plan.js";
import type { Seen } from "./filmFrames.js";
import type { Word } from "./words.js";

/** Under this mean light (of 255) a frame is black. */
const BLACK = 16;
/** Under this contrast a line is hard to read. */
const READABLE = 3;
/** A viewer reads about this many words a second. */
const WORDS_A_SECOND = 3;

const seconds = (v: number) => String(Math.round(v * 100) / 100);
const plain = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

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

const share = (part: number, whole: number) => Math.round((part / Math.max(1, whole)) * 100);

/** Each two of the effect's lines that run into each other: over a fifth of the smaller one is under the other. */
export function runInto(lines: Seen["lines"]): string[] {
  const out: string[] = [];
  const worded = lines.filter((line) => line.text.trim().length > 1);
  worded.forEach((a, k) => {
    for (const b of worded.slice(k + 1)) {
      const smaller = Math.max(1, Math.min(a.w * a.h, b.w * b.h));
      if (over(a, b) / smaller > 0.2)
        out.push(`"${a.text.slice(0, 40)}" and "${b.text.slice(0, 40)}" run into each other`);
    }
  });
  return out;
}

/** One frame said as facts: where it is, what the effect shows and how readable, the captions, what overlaps what. */
// fallow-ignore-next-line complexity
export function frameFacts(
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
  if (one.light !== null && one.light < BLACK)
    out.push(`THE PICTURE IS BLACK (light ${one.light} of 255)`);
  const face = head && {
    x: head[0] * one.width,
    y: head[1] * one.height,
    w: (head[2] - head[0]) * one.width,
    h: (head[3] - head[1]) * one.height,
  };
  for (const [n, line] of one.lines.entries()) {
    const notes: string[] = [
      `at x ${line.x}, y ${line.y}, ${line.w}x${line.h} px, ${line.size} px type (${share(line.size, one.height)}% of the frame's height)`,
    ];
    const c = one.contrast?.[n];
    if (c !== undefined) notes.push(`contrast ${c}:1${c < READABLE ? " (hard to read)" : ""}`);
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
  out.push(...runInto(one.lines));
  if (one.pictures.length) out.push(`pictures: ${one.pictures.join(", ")}`);
  if (one.at >= p.start && one.at < p.end && !one.lines.length && !one.pictures.length)
    out.push("the effect shows no words and no picture");
  const captions = one.captions.map((c) => c.text).join(" / ");
  out.push(captions ? `captions: "${captions.slice(0, 100)}"` : "no captions");
  const shown = one.file ? "" : ", read from the page, not pictured";
  return `Frame ${k + 1}, ${seconds(one.at)} s of the clip (${when}${shown}): ${out.join("; ")}.`;
}

/** Across the frames: how long each line stays against how long it takes to read, words left from the template, and
 * whether the effect shows what is said at all. */
export function wholeFacts(p: Placed, seen: Seen[], words: Word[], step: number): string[] {
  const own = ownOf(p.effect.template);
  const said = plain(
    words.flatMap((w) => (w.end > p.start && w.start < p.end ? [w.text] : [])).join(" "),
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
    const reading = Math.max(READ_LEAST, count / WORDS_A_SECOND);
    if (shown < reading)
      out.push(
        `"${text.slice(0, 80)}" (${count} word${count === 1 ? "" : "s"}) is on screen about ${seconds(shown)} s; reading it takes about ${seconds(reading)} s, and words shown under ${READ_LEAST} s in all take the effect off`,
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
  const black = inside.filter((one) => one.light !== null && one.light < BLACK).length;
  if (black) out.push(`${black} of its ${inside.length} frames are black`);
  return out;
}
