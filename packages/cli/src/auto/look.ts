// Steps look, faults and finish: a few frames of every effect as it plays in the project, what is broken in them (the face
// drawn over, measured here; the rest asked of the look model), put right once by asking the fit again, and what stays
// broken taken off. Then the run's account.
import { execFile } from "node:child_process";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { type Clip, cutOf, exec, tiled } from "./clip.js";
import { lookAsk } from "./fit.js";
import { folderIn, makeFile } from "./output.js";
import { selfCommand } from "./cutouts.js";
import { isObject, type Json, jsonIn, listOf, numberText, objectOf, round } from "./json.js";
import { besideFace } from "./layout.js";
import { flooredGaps } from "./gapFill.js";
import { FILLED_FILE, LAYOUT_FILE } from "./layoutKept.js";
import type { Placed } from "./plan.js";
import { type Ask, imagePart } from "./read.js";
import { FACE, faceIn } from "./said.js";
import { layHere, partsOfWork, planned } from "./steps.js";
import type { Work } from "./work.js";

const LOOKS_AT = [0.25, 0.6, 1];
export const FACE_COVERED = 0.012;
const SNAPSHOT_MS = 180_000;
const execFileAsync = promisify(execFile);

const momentsOf = (p: Placed) =>
  LOOKS_AT.map((part) =>
    round(p.start + Math.min(part * (p.end - p.start), p.end - p.start - 0.1)),
  );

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
        "-i",
        file,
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

/** The face drawn over: how much and when, or nothing. */
async function faceCovered(
  p: Placed,
  shots: string,
  clip: Clip,
  work: Work,
): Promise<string | null> {
  const motion = await work.motion();
  for (const [k, part] of LOOKS_AT.entries()) {
    const t = Math.min(part * (p.end - p.start), p.end - p.start - 0.1);
    const box = faceIn(motion, clip, p.start + t - 0.2, p.start + t + 0.2, FACE);
    if (!box) continue;
    const was = join(shots, `${p.id}.${k}.was.jpg`);
    const cut = await cutOf(p, clip, work.dir);
    await makeFile(was, (fresh) =>
      exec("ffmpeg", [
        "-v",
        "error",
        "-y",
        "-ss",
        numberText(t),
        "-i",
        cut,
        "-frames:v",
        "1",
        "-vf",
        "scale=-2:800",
        "-q:v",
        "3",
        fresh,
      ]),
    );
    const covered = await coveredIn(was, join(shots, `${p.id}.${k}.jpg`), box, clip);
    if (covered !== null && covered > FACE_COVERED)
      return `face: it is drawn over the face: ${p.id} (${p.effect.id}) ${Math.round(covered * 100)}% at ${t.toFixed(1)} s`;
  }
  return null;
}

/** What is placed now, as checked. */
async function placedNow(work: Work): Promise<Placed[]> {
  return (await layHere(work)).live.map((one) => one.p).sort((a, b) => a.start - b.start);
}

export interface Looking {
  /** look-ask.json: one look call's input per effect. */
  ask: string;
  asks: { id: string; job: "look"; parts: Ask["parts"] }[];
  faults: { id: string; fault: string }[];
}

/** Step look: frames of the effects still to look at, the face check, and one look call's input per effect. */
export async function lookStep(work: Work): Promise<Looking> {
  const clip = await work.clip();
  const state = work.has("looked.json") ? objectOf(await work.json("looked.json")) : {};
  const wanted = Array.isArray(state.left) ? new Set(listOf(state.left).map(String)) : null;
  const some = (await placedNow(work)).filter((p) => !wanted || wanted.has(p.id));
  const out: Looking = { ask: work.file("look-ask.json"), asks: [], faults: [] };
  await rm(work.file("look.json"), { force: true });
  if (!some.length) {
    await work.write("look-ask.json", JSON.stringify({ asks: [] }));
    await work.write("faces.json", []);
    return out;
  }
  const frames = work.file("snapshots");
  const shots = work.file("shots");
  await rm(frames, { recursive: true, force: true });
  folderIn(work.dir, shots);
  const [command, args] = selfCommand([
    "snapshot",
    work.state.project,
    "--at",
    some.flatMap(momentsOf).join(","),
    "--no-end",
    "--json",
    "-o",
    frames,
  ]);
  await work.timed("snapshots", () =>
    execFileAsync(command, args, { timeout: SNAPSHOT_MS, maxBuffer: 64 * 1024 * 1024 }),
  );
  const stills = (await readdir(frames)).filter((name) => /^frame-\d+.*\.png$/.test(name)).sort();
  if (stills.length !== some.length * LOOKS_AT.length)
    throw new Error(`${stills.length} snapshots for ${some.length} effects`);
  const parts = (await partsOfWork(work)).flat();
  await Promise.all(
    some.map(async (p, n) => {
      const three = await Promise.all(
        LOOKS_AT.map(async (_, k) => {
          const file = join(shots, `${p.id}.${k}.jpg`);
          await makeFile(file, (fresh) =>
            exec("ffmpeg", [
              "-v",
              "error",
              "-y",
              "-i",
              join(frames, stills[n * LOOKS_AT.length + k] ?? ""),
              "-vf",
              "scale=-2:800",
              "-q:v",
              "4",
              fresh,
            ]),
          );
          return file;
        }),
      );
      const picture = join(shots, `${p.id}.jpg`);
      await tiled(three, picture, 3);
      const face = besideFace(p) ? await faceCovered(p, shots, clip, work).catch(() => null) : null;
      if (face) out.faults.push({ id: p.id, fault: face });
      const said = parts.find((row) => row.id === p.id)?.said ?? "";
      out.asks.push({
        id: p.id,
        job: "look",
        parts: [{ text: lookAsk(p.effect.name, said) }, await imagePart(picture)],
      });
    }),
  );
  out.asks.sort((a, b) => a.id.localeCompare(b.id));
  await work.write("look-ask.json", JSON.stringify({ asks: out.asks }));
  await work.write("faces.json", out.faults);
  return { ...out, asks: out.asks.map((one) => ({ ...one, parts: [] })) };
}

/** A look answer's fault, as the fit is told it. */
export function faultOf(given: Json): string | null {
  const one = isObject(given) ? given : {};
  return typeof one.fault === "string" && one.fault
    ? `${one.fault}: ${String(one.why ?? "")}`
    : null;
}

export interface Fixing {
  /** The effects whose fit is asked again, with that call's input (again-ask-<id>.json) and the part to place it with. */
  again: { id: string; part: number; ask: string }[];
}

/** What the last look found broken: the face check, and the look answers in look.json ({"<id>": answer}). */
async function faultsFound(work: Work): Promise<Map<string, string>> {
  const faces = listOf(work.has("faces.json") ? await work.json("faces.json") : []).filter(
    isObject,
  );
  const found = new Map(faces.map((one) => [String(one.id), String(one.fault)]));
  const answers = work.has("look.json")
    ? objectOf(await work.json("look.json").catch(() => ({})))
    : {};
  for (const [id, given] of Object.entries(answers)) {
    if (found.has(id)) continue;
    const fault = faultOf(typeof given === "string" ? jsonOr(given) : given);
    if (fault) found.set(id, fault);
  }
  return found;
}

const jsonOr = (text: string): Json => {
  try {
    return jsonIn(text);
  } catch {
    return null;
  }
};

export async function againOf(
  work: Work,
  id: string,
  said: (values: string) => Ask["parts"],
): Promise<{ part: number; ask: Ask } | null> {
  const k = (await partsOfWork(work)).findIndex((rows) => rows.some((row) => row.id === id));
  if (k < 0 || !work.has(`fit-ask-${k + 1}.json`)) return null;
  const fit = objectOf(await work.json(`fit-ask-${k + 1}.json`));
  const values = JSON.stringify(await work.json(`auto-plan-${k + 1}.json`), null, 1);
  return {
    part: k + 1,
    ask: { job: "fit", parts: [...(listOf(fit.parts) as Ask["parts"]), ...said(values)] },
  };
}

/** Step faults (optional, between look and finish): each broken effect asked of the fit again, once. What is put right
 * is placed with `place --again <id>`, and only those are looked at again. */
export async function faultsStep(work: Work): Promise<Fixing> {
  const found = await faultsFound(work);
  const looked = await placedNow(work);
  const out: Fixing = { again: [] };
  for (const [id, fault] of found) {
    await work.noted({ job: "fault", id, fault });
    const p = looked.find((one) => one.id === id);
    if (!p) continue;
    const again = await againOf(work, id, (values) => [
      {
        text: `This was rendered and ${id} (${p.effect.id}) is broken: ${fault}. The last picture is three moments of it. The values were:\n${values}\nAnswer with one object, {"params": {...}, "slots": {...}}, holding only the values that change to put that right.`,
      },
    ]);
    if (!again) continue;
    const ask: Ask = {
      ...again.ask,
      parts: [...again.ask.parts, await imagePart(work.file(join("shots", `${id}.jpg`)))],
    };
    await work.write(`again-ask-${id}.json`, JSON.stringify(ask));
    out.again.push({ id, part: again.part, ask: work.file(`again-ask-${id}.json`) });
  }
  await work.write("looked.json", { left: out.again.map((one) => one.id) });
  return out;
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
}

/** Step finish: the run's account, and what was made kept beside the plan. */
export async function finishStep(
  work: Work,
  waiting: { id: string; reason: string }[] = [],
): Promise<Done> {
  // What the last look saw broken in a way every viewer sees is taken off; the rest stays as it plays.
  const broken = [...(await faultsFound(work))]
    .filter(([, fault]) => /^face|^empty|^sample/.test(fault))
    .map(([id, reason]) => ({ id, reason }));
  if (broken.length) await dropFromHere(work, broken);
  await flooredGaps(work).catch(() => []);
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
  await work.write(
    "report.json",
    JSON.stringify(
      {
        clip: (await work.clip()).src,
        style: style?.id ?? null,
        captions,
        effects: kept.map(
          (p) => `${p.start.toFixed(1)}-${p.end.toFixed(1)} s ${p.effect.name} (${p.effect.id})`,
        ),
        left_out: done.left_out,
        ...(work.has(FILLED_FILE) ? { filled: await work.json(FILLED_FILE) } : {}),
        ...(work.has(LAYOUT_FILE) ? { layout: await work.json(LAYOUT_FILE) } : {}),
      },
      null,
      2,
    ),
  );
  return done;
}
