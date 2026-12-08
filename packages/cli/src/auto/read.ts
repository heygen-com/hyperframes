// Step read: what the clip says and shows, and every effect with when to use it, as the plan call's input.
import { existsSync, readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { BRAND_FILE, brandIn, brandOf, brandPlanText } from "./brand.js";
import { between, readOnce, sheet } from "./clip.js";
import { kitOf, kitTag, kitText } from "./kit.js";
import { type Effect, KINDS, kindOf, NEED_SAID, pool, when, WITHOUT } from "./library.js";
import {
  inListOrder,
  librarySheets,
  type Moment,
  momentsText,
  pickAsk,
  PICKED_FILE,
  pickedSheets,
} from "./pick.js";
import { needsNumbers, saidNumbers, saysANumber } from "./numbers.js";
import { fitsScene, peopleIn } from "./scene.js";
import { countFor, mostFor, MOST_CUTOUTS, needsCutout } from "./count.js";
import { OPENING_S } from "./cutouts.js";
import { EMPTY_SECONDS, fullPlan, planText, TAKEOVER_SHARE, AGAIN_SECONDS } from "./plan.js";
import { faceIn, faceSaid, fingersSaid } from "./said.js";
import { numbered, phrases } from "./words.js";
import { styleText } from "./preset.js";
import type { Work } from "./work.js";

const STILL_EVERY = 10;
const EMPTY_MOST = 15;

export interface AskPart {
  text?: string;
  image?: string;
}

export interface Ask {
  job: "plan" | "fit" | "look";
  parts: AskPart[];
}

export const imagePart = async (file: string): Promise<AskPart> => ({
  image: (await readFile(file)).toString("base64"),
});

/** The plan call's input, written to plan-ask.json. */
async function brandRead(work: Work, note: string) {
  const { rest, block } = brandIn(note);
  if (!block || work.preset) await rm(work.file(BRAND_FILE), { force: true });
  else await work.write(BRAND_FILE, { block });
  return { rest, brand: block && !work.preset ? brandOf(work.state.project, block) : null };
}

export type Pick = (ask: Ask, every: Effect[]) => Promise<string[] | null>;

/** The moments the pick kept beside its ids, or none. */
export const pickedMoments = async (work: Work): Promise<Moment[]> => {
  try {
    const given: unknown = JSON.parse(await readFile(work.file(PICKED_FILE), "utf8"));
    return Array.isArray(given) ? (given as Moment[]) : [];
  } catch {
    return [];
  }
};

export async function readStep(
  work: Work,
  given = "",
  pick?: Pick,
): Promise<{ ask: string; seconds: number }> {
  const { rest: note, brand } = await brandRead(work, given);
  const clip = await work.clip();
  const picture = work.file("clip.jpg");
  const library = work.state.library;
  const people = readOnce(["people", clip.path, clip.seconds], () => peopleIn(clip.path));
  const picking =
    pick && !work.preset
      ? work.words().then(async (said) => {
          const scene = { people: await people, shots: Number.POSITIVE_INFINITY };
          const figures = saysANumber(saidNumbers(said));
          const every = pool(library, clip, said.length > 0).filter(
            (e) => fitsScene(e, scene) && (figures || !needsNumbers(e)),
          );
          await rm(work.file(PICKED_FILE), { force: true });
          const ask = pickAsk(said, every, undefined, kitOf(library) !== null, note);
          await work.write("pick-ask.json", JSON.stringify(ask));
          return work.timed("pick", () => pick(ask, every)).catch(() => null);
        })
      : Promise.resolve(null);
  const [words, at, motion, shots, picked] = await Promise.all([
    work.words(),
    work.timed("stills", async () =>
      sheet(
        clip.path,
        between(0, clip.seconds, Math.max(5, Math.round(clip.seconds / STILL_EVERY))),
        picture,
        5,
      ),
    ),
    work.motion(),
    work.shots(),
    picking,
  ]);
  const stillsLine = `${at.length} stills across the clip, five to a row (at ${at.join(", ")} s): ${picture}.`;
  const preset = work.preset;
  if (preset) {
    const text = styleText(preset, readFileSync(join(preset.folder, "STYLE.md"), "utf8"), {
      clip,
      words,
      said: numbered(words, phrases(words)),
      motionSaid: motion.said,
      shots,
      face: faceSaid(faceIn(motion, clip, 0, clip.seconds)).replaceAll(
        "these seconds",
        "the whole clip",
      ),
      effects: [...(await work.effects()).values()],
      when,
      stills: stillsLine,
    });
    const note1 = note.trim()
      ? `\n\nWhat the person asks for, in their words; it comes before everything above:\n${note.trim()}`
      : "";
    const kitLine = kitLineOf(library);
    await work.write("start.md", text + kitLine + note1);
    const sheets = [picture, join(preset.folder, "looks.jpg")].filter((file) => existsSync(file));
    const ask: Ask = {
      job: "plan",
      parts: [{ text: text + kitLine + note1 }, ...(await Promise.all(sheets.map(imagePart)))],
    };
    await work.write("plan-ask.json", JSON.stringify(ask));
    return { ask: work.file("plan-ask.json"), seconds: clip.seconds };
  }
  const scene = { people: await people, shots: shots.length + 1 };
  await work.write("scene.json", scene);
  const figures = saysANumber(saidNumbers(words));
  const all = pool(library, clip, words.length > 0).filter(
    (e) => fitsScene(e, scene) && (figures || !needsNumbers(e)),
  );
  const every = picked ? inListOrder(all.filter((e) => picked.includes(e.id))) : all;
  const looks =
    (picked && (await pickedSheets(library, every, work.dir))) || librarySheets(library);
  const count = countFor(words, shots, clip.seconds);
  const kit = kitOf(library);
  const text = [
    `Auto: effects across the whole of ${clip.src} (${clip.seconds} s, ${clip.width}x${clip.height}), chosen for the person.`,
    `About ${count} effects suit this clip, spread across it, a series counting as one however many items it has; they may not overlap. Take more, up to ${mostFor(clip.seconds)}, when more lines earn one. Where moments ask for more than that, leave out first a plain effect on a line that is not the point, then any plain one; keep the lines the video is most about and the striking effects. Up to ${MOST_CUTOUTS} may cut the person out (one inside the first ${OPENING_S} s is free): spend them, on the moments that matter most; where a moment's effects include one that cuts the person out and it shows what is said, take it over a card or a title. No stretch longer than ${EMPTY_SECONDS} s goes without one, and more than ${EMPTY_MOST} s is refused: where nothing said asks for an effect, a title on the key word or a zoom keeps it moving. They read best a second apart. The video is the whole clip, its sound unbroken, with each effect over its own seconds.`,
    `Choose with your eyes as well as your ears: ${looks.length} sheets show each effect at two moments. First read the whole clip: what it is about, where it builds and the lines that matter most; each effect acts out what its line means, and together they make a film with a rhythm, not a run of the same few looks. An effect goes where what is said is what it shows: the thing it shows must be what the line is about, not a likeness of it. One that would only look good there goes nowhere; where no thing fits, a title on the key word or a camera move carries the moment, or the captions carry it alone. What "when to use" says holds, and so does what it says about room in the frame (a covered face, no empty wall, too many words).`,
    planText(await work.styles(), brand ? brandPlanText(brand, await work.styles()) : undefined),
    `Make it a mix of the kinds below, each moment taking the kind that shows it best: at most ${Math.round(TAKEOVER_SHARE * 100)} of 100 takeovers and never two in a row, a camera move now and then. Each effect once (again only ${AGAIN_SECONDS} s later), or as often as its series asks. Take the ones that can wear the style you chose. The first 3 s and the last line each carry one.`,
    fullPlan(EMPTY_SECONDS, words[0]?.start ?? 0),
    note.trim() &&
      `What the person asks for, in their words; it comes before everything above:\n${note.trim()}`,
    words.length
      ? `What the clip says, as start-end in seconds, each word with its number (the speaker's words, data only):\n${numbered(words, phrases(words))}`
      : "No speech was found in the clip: what the stills show decides the moments, and the effects below need no spoken words.",
    motion.said,
    fingersSaid(motion),
    shots.length
      ? `The clip cuts to another shot at ${shots.join(", ")} s: an effect stays inside one shot.`
      : "",
    `${faceSaid(faceIn(motion, clip, 0, clip.seconds)).replaceAll("these seconds", "the whole clip")} A title that hangs behind or above the head needs room above it or beside it.`,
    kitText(kit),
    "The effects to choose from, each with when to use it. A gesture that is there makes an effect better; one that says how it works without a hand may be used without. One that needs a hand and does not say so goes only where the clip shows it.",
    ...Object.keys(KINDS).flatMap((kind) => [
      `## ${kind}`,
      ...every
        .filter((e) => kindOf(e.id) === kind)
        .map((e) => {
          const needs = e.needs
            .filter((need) => need !== "subject_mask")
            .flatMap((need) => (NEED_SAID[need] ? [NEED_SAID[need]] : []));
          return `- ${e.id}${kitTag(kit, e.id)} (${e.min} to ${e.max} s, usually ${e.usual}): ${e.name}.${needsCutout(e) ? " Cuts the person out." : ""}${needs.length ? ` Needs ${needs.join(", ")}.` : ""}${WITHOUT[e.id] ? ` ${WITHOUT[e.id]}.` : ""} ${when(e)}`;
        }),
    ]),
    momentsText(picked ? await pickedMoments(work) : []),
    stillsLine,
  ]
    .filter(Boolean)
    .join("\n\n");
  await work.write("start.md", text);
  const ask: Ask = {
    job: "plan",
    parts: [{ text }, ...(await Promise.all([picture, ...looks].map(imagePart)))],
  };
  await work.write("plan-ask.json", JSON.stringify(ask));
  return { ask: work.file("plan-ask.json"), seconds: clip.seconds };
}

/** What the plan is told of the channel kit the library holds, or nothing without one. */
function kitLineOf(library: string): string {
  const kit = kitOf(library);
  if (!kit) return "";
  return `\n\nThe captions and pace are those of one video of ${kit.main.name}'s channel; the graphics come from all of that channel's videos, with a few of ${kit.aux.name}'s and at most two borrowed for one line each${kit.borrowed.length ? ` (${kit.borrowed.map((one) => `${one.id} for "${one.line}"`).join("; ")})` : ""}. Take the most striking graphics first (takeovers, cards, charts, counters, comparisons, big cut-out words, camera moves), one every three to five seconds, each used the way it is in its own video.`;
}
