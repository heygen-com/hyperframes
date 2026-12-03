// Where the captions give way, measured on the film: an effect whose page holds the words being said has the captions
// give way only for the seconds its frames show those words, and not at all when they never show. A page can hold
// words that never reach the screen (a track turned off, words behind the person, a line that lands late).
// Any other effect that shows a word as it is being said (a typed keyword, a reply, a label) has the captions give way
// for those seconds too: the same word twice on screen at once reads as a mistake.
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { filmFrames } from "./filmFrames.js";
import { folderIn } from "./output.js";
import type { Placed } from "./plan.js";
import type { Live } from "./layout.js";
import { SAID_SHOWN } from "./saidShown.js";
import type { Word } from "./words.js";
import type { Work } from "./work.js";

/** {"<id>": [[from, to], ...] | null}: the seconds each effect shows the words said; null where it never does. */
export const CAPTIONS_SHOWN = "captions-shown.json";
const SHOTS = "caption-shots";

/** Words too common to tell that an effect repeats what is said. */
const SMALL = new Set(
  "the a an and or but to of in on at for with it its is are was be i i'm i'll you your we my me so this that".split(" "),
);
/** How near a word must be said to the frame that shows it, before and after. */
const SAID_BEFORE = 2;
const SAID_AFTER = 1;
const STEP = 0.5;

const plain = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1);

/** Runs of frame times no more than a step apart, widened by a quarter second and kept inside the effect. */
function spansOf(times: number[], p: Placed): [number, number][] {
  const out: [number, number][] = [];
  for (const t of [...times].sort((a, b) => a - b)) {
    const last = out[out.length - 1];
    if (last && t - last[1] <= STEP + 0.01) last[1] = t;
    else out.push([t, t]);
  }
  return out.map(([a, b]) => [Math.max(p.start, a - 0.25), Math.min(p.end, b + 0.25)]);
}

/** The effects the captions give way to, measured: the seconds each shows the words said, kept for the layout. */
export async function captionsMeasured(work: Work, live: Live[], words: Word[]): Promise<void> {
  const ps: Placed[] = live.map((one) => one.p);
  const whole = new Set(
    live.filter((one) => one.notes.some((note) => note.startsWith(SAID_SHOWN))).map((one) => one.p.id),
  );
  if (!ps.length) return;
  const clip = await work.clip();
  const dir = work.file(SHOTS);
  await rm(dir, { recursive: true, force: true });
  folderIn(work.dir, dir);
  const groups: Placed[][] = [[], [], []];
  ps.forEach((p, k) => groups[k % 3]?.push(p));
  const maps = await Promise.all(
    groups
      .filter((g) => g.length)
      .map((g) =>
        filmFrames(
          work.state.project,
          g.map((p) => ({ id: p.id, start: p.start, end: p.end })),
          clip.seconds,
          join(dir),
        ),
      ),
  );
  const frames = new Map(maps.flatMap((m) => [...m]));
  const saidIn = (from: number, to: number, small: boolean) =>
    new Set(
      plain(
        words
          .filter((w) => w.end > from && w.start < to)
          .map((w) => w.text)
          .join(" "),
      ).filter((w) => small || (w.length > 2 && !SMALL.has(w))),
    );
  const out: Record<string, [number, number][] | null> = {};
  for (const p of ps) {
    const all = whole.has(p.id) ? saidIn(p.start, p.end, true) : null;
    const showing = (frames.get(p.id) ?? [])
      .filter((one) => one.at >= p.start && one.at < p.end)
      .filter((one) => {
        const said = all ?? saidIn(one.at - SAID_BEFORE, one.at + SAID_AFTER, false);
        return plain(one.lines.map((l) => l.text).join(" ")).some((w) => said.has(w));
      })
      .map((one) => one.at);
    if (showing.length) out[p.id] = spansOf(showing, p);
    else if (whole.has(p.id)) out[p.id] = null;
  }
  await work.write(CAPTIONS_SHOWN, JSON.stringify(out));
}
