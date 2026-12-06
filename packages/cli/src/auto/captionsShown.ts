// Where the captions give way, measured on the film: an effect whose page holds the words being said has the captions
// give way only for the seconds its frames show those words, and not at all when they never show. A page can hold
// words that never reach the screen (a track turned off, words behind the person, a line that lands late).
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { fewFrames, filmFrames } from "./filmFrames.js";
import { folderIn } from "./output.js";
import type { Placed } from "./plan.js";
import type { Live } from "./layout.js";
import { SAID_SHOWN } from "./saidShown.js";
import type { Word } from "./words.js";
import type { Work } from "./work.js";

/** {"<id>": [from, to] | null}: the seconds each effect shows the words said; null where it never does. */
export const CAPTIONS_SHOWN = "captions-shown.json";
const SHOTS = "caption-shots";

const plain = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1);

/** The effects the captions give way to, measured: the seconds each shows the words said, kept for the layout. */
export async function captionsMeasured(work: Work, live: Live[], words: Word[]): Promise<void> {
  const ps: Placed[] = live
    .filter((one) => one.notes.some((note) => note.startsWith(SAID_SHOWN)))
    .map((one) => one.p);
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
          // Only the words on screen are read here; with few frames none is pictured.
          fewFrames() ? 0 : undefined,
        ),
      ),
  );
  const frames = new Map(maps.flatMap((m) => [...m]));
  const out: Record<string, [number, number] | null> = {};
  for (const p of ps) {
    const said = new Set(
      plain(
        words
          .filter((w) => w.end > p.start && w.start < p.end)
          .map((w) => w.text)
          .join(" "),
      ),
    );
    const showing = (frames.get(p.id) ?? [])
      .filter((one) => one.at >= p.start && one.at < p.end)
      .filter((one) => plain(one.lines.map((l) => l.text).join(" ")).some((w) => said.has(w)))
      .map((one) => one.at);
    out[p.id] = showing.length
      ? [
          Math.max(p.start, Math.min(...showing) - 0.25),
          Math.min(p.end, Math.max(...showing) + 0.25),
        ]
      : null;
  }
  await work.write(CAPTIONS_SHOWN, out);
}
