// The face check's measure, what is taken off, and step finish: the run's account. The look itself is lookRound.ts.
import { type Clip, exec, pictureInput } from "./clip.js";
import { type Json, objectOf, round } from "./json.js";
import { captionsMeasured } from "./captionsShown.js";
import { flooredGaps } from "./gapFill.js";
import { FILLED_FILE, LAYOUT_FILE } from "./layoutKept.js";
import { saidOff } from "./saidShown.js";
import { layHere, planned } from "./steps.js";
import type { Work } from "./work.js";

export const FACE_COVERED = 0.012;
/** The look round's account: each effect looked at, its answer and what became of it. */
export const LOOKED_FILE = "looked.json";

/** How much of the face box each picture pair changed: null where most of the picture changed, which is an effect that
 * moves or replaces the shot on purpose. */
// fallow-ignore-next-line complexity
export async function coveredIn(
  was: string,
  now: string,
  box: number[],
  clip: Clip,
): Promise<number | null> {
  const high = 400;
  const wide = Math.max(2, Math.round((high * clip.width) / clip.height / 2) * 2);
  const raw = async (file: string) =>
    (
      await exec("ffmpeg", [
        "-v",
        "error",
        ...pictureInput(file),
        "-frames:v",
        "1",
        "-vf",
        `scale=${wide}:${high}`,
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
        "-",
      ])
    ).stdout;
  const [a, b] = await Promise.all([raw(was), raw(now)]);
  if (a.length < wide * high * 3 || b.length < wide * high * 3) return null;
  const changed = (x: number, y: number) => {
    const at = (y * wide + x) * 3;
    return (
      Math.max(
        Math.abs(a[at]! - b[at]!),
        Math.abs(a[at + 1]! - b[at + 1]!),
        Math.abs(a[at + 2]! - b[at + 2]!),
      ) > 110
    );
  };
  let all = 0;
  for (let y = 0; y < high; y += 1) for (let x = 0; x < wide; x += 1) if (changed(x, y)) all += 1;
  const [left = 0, top = 0, right = 0, bottom = 0] = box;
  const [x0, x1] = [Math.floor(Math.max(0, left) * wide), Math.floor(Math.min(1, right) * wide)];
  const [y0, y1] = [Math.floor(Math.max(0, top) * high), Math.floor(Math.min(1, bottom) * high)];
  let inFace = 0;
  for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) if (changed(x, y)) inFace += 1;
  const size = (x1 - x0) * (y1 - y0);
  return all / (wide * high) > 0.3 || size <= 0 ? null : round(inFace / size);
}

export async function dropFromHere(
  work: Work,
  dropped: { id: string; reason: string }[],
): Promise<void> {
  const here = objectOf(await work.json("here.json"));
  const notes = objectOf(here.notes);
  const left = objectOf(here.left_out);
  for (const { id, reason } of dropped) {
    delete notes[id];
    left[id] = reason;
  }
  await work.write("here.json", { notes, left_out: left });
  await layHere(work);
}

export interface Done {
  type: "done";
  captions: number;
  effects: { id: string; effect: string; start: number; end: number; live: boolean }[];
  left_out: { id: string; effect: string; start: number; end: number; reason: string }[];
  run_id: string;
  library_version: string | null;
  library_serial: number | null;
  /** Why the final browser pass did not finish, when it did not: only pages a look passed were kept. */
  not_checked?: string;
}

/** Step finish: the run's account, and what was made kept beside the plan. */
export async function finishStep(
  work: Work,
  waiting: { id: string; reason: string }[] = [],
): Promise<Done> {
  await flooredGaps(work).catch(() => []);
  await captionsMeasured(work, (await layHere(work)).live, await work.words()).catch(
    () => undefined,
  );
  const { captions, live } = await layHere(work);
  const all = await planned(work);
  const here = objectOf((work.has("here.json") ? await work.json("here.json") : {}) as Json);
  const left = objectOf(here.left_out);
  const placedIds = new Set(live.map((one) => one.p.id));
  for (const p of all)
    if (!placedIds.has(p.id) && !(p.id in left))
      left[p.id] = waiting.find((one) => one.id === p.id)?.reason ?? "it was not placed";
  const kept = live.map((one) => one.p).sort((a, b) => a.start - b.start);
  const done: Done = {
    type: "done",
    captions,
    effects: kept.map((p) => ({
      id: p.id,
      effect: p.effect.id,
      start: p.start,
      end: p.end,
      live: true,
    })),
    left_out: all
      .filter((p) => p.id in left)
      .map((p) => ({
        id: p.id,
        effect: p.effect.id,
        start: p.start,
        end: p.end,
        reason: String(left[p.id]),
      })),
    run_id: work.state.run_id,
    library_version: work.state.library_version ?? null,
    library_serial: work.state.library_serial ?? null,
  };
  const style = await work.style();
  const said = saidOff(live);
  await work.write(
    "report.json",
    JSON.stringify(
      {
        clip: (await work.clip()).src,
        style: style?.id ?? null,
        captions,
        // Effects that show the words being said, the captions off their seconds.
        ...(Object.keys(said).length ? { captions_give_way: said } : {}),
        effects: kept.map(
          (p) => `${p.start.toFixed(1)}-${p.end.toFixed(1)} s ${p.effect.name} (${p.effect.id})`,
        ),
        left_out: done.left_out,
        ...(work.has(FILLED_FILE) ? { filled: await work.json(FILLED_FILE) } : {}),
        ...(work.has(LAYOUT_FILE) ? { layout: await work.json(LAYOUT_FILE) } : {}),
        ...(work.has(LOOKED_FILE) ? { look: await work.json(LOOKED_FILE) } : {}),
      },
      null,
      2,
    ),
  );
  return done;
}
