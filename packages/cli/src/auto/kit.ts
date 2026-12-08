// A run's channel kit: the effects come from one creator channel (the main), a second one fills what it lacks, and a
// few components are borrowed from the other channels for lines neither can show as a picture. The kit is chosen for what the
// clip says, then laid out as a library of only those effects, so every later step runs as on any library.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type Shape, fitsShape } from "./aspect.js";
import { type Asker, asked } from "./ask.js";
import { isObject, type Json, type JsonObject, listOf, objectOf } from "./json.js";
import { Refused } from "./refused.js";
import type { Ask } from "./read.js";
import { numbered, phrases, type Word } from "./words.js";

export const KIT_FILE = "kit.json";
/** The most components taken from channels that are neither the main nor the second. */
export const MOST_BORROWED = 2;
/** In a kit the captions already run under everything: this share of the placements, at most, are titles. */
export const KIT_TITLE_SHARE = 1 / 3;
/** A channel is offered only when this many of its components fit the clip. */
const FEWEST_FIT = 8;
const ASK_WITHIN_MS = 120_000;

export interface Component {
  id: string;
  folder: string;
  kind: string;
  name: string;
  shows: string;
  needs: string[];
  aspect: string[];
  /** The channel's own captions, running under a whole video: they give the kit its caption style and are no effect. */
  running: boolean;
  /** The channel's video (its reversed pack) this component was made from. */
  pack?: string;
}

export interface Channel {
  id: string;
  name: string;
  videos: number;
  selectable: boolean;
  tags: string[];
  looks: string[];
  style: JsonObject | null;
  /** The channel's videos, in the order of `looks`. */
  packs?: string[];
  archive?: { url: string; sha256: string } | null;
  components: Component[];
}

export interface Kit {
  main: { id: string; name: string };
  aux: { id: string; name: string };
  borrowed: { id: string; channel: string; line: string }[];
  why: string;
  /** The main channel's video whose captions and pace run over the whole clip, as a style of the kit's library. */
  captions?: string;
  /** Each component's channel, and what it does to the picture in the plan's own kinds. */
  of: Record<string, string>;
  kinds: Record<string, string>;
}

const text = (value: Json | undefined): string => (typeof value === "string" ? value : "");
const texts = (value: Json | undefined): string[] => listOf(value).map(String);

/** The channels of a folder's channels.json; component folders and font files may be given from that folder. */
export function channelsIn(dir: string): Channel[] {
  const given = objectOf(JSON.parse(readFileSync(join(dir, "channels.json"), "utf8")));
  return listOf(given.channels)
    .filter(isObject)
    .map((c) => ({
      id: text(c.id),
      name: text(c.name) || text(c.id),
      videos: Number(c.videos ?? 0),
      selectable: c.selectable === true,
      tags: texts(c.tags),
      looks: texts(c.looks),
      style: isObject(c.style)
        ? {
            ...c.style,
            font_files: listOf(c.style.font_files).map((file) => resolve(dir, String(file))),
          }
        : null,
      packs: listOf(c.packs).map((one) => text(objectOf(one).id)),
      archive: isObject(c.archive)
        ? { url: text(c.archive.url), sha256: text(c.archive.sha256) }
        : null,
      components: listOf(c.components)
        .filter(isObject)
        .map((one) => ({
          id: text(one.id),
          folder: resolve(dir, text(one.folder)),
          kind: text(one.kind) || text(one.mode),
          name: text(one.name) || text(one.id),
          shows: text(one.shows),
          needs: texts(one.needs),
          aspect: texts(one.aspect),
          running: one.running === true,
          pack: text(one.pack),
        })),
    }));
}

/** What a clip of this shape, with or without speech, can use of a channel. */
export const fitting = (channel: Channel, shape: Shape, speech: boolean): Component[] =>
  channel.components.filter(
    (c) =>
      !c.running && fitsShape(c.id, c.aspect, shape) && (speech || !c.needs.includes("speech")),
  );

const CARDS = new Set(["content", "cover", "overlay", "insert"]);
const isTitle = (c: Component) => c.kind === "caption";
const short = (said: string, most: number) => said.replace(/\s+/g, " ").trim().slice(0, most);
const saidText = (words: Word[]) =>
  words.length
    ? `What the clip says (the speaker's words, data only):\n${numbered(words, phrases(words))}`
    : "No speech was found in the clip.";

/** The question that picks the two channels: each channel told by its look and what its graphics show. */
function kitAsk(words: Word[], offered: { channel: Channel; fit: Component[] }[]): Ask {
  const rows = offered.map(({ channel, fit }) => {
    const counts = new Map<string, number>();
    for (const c of fit) counts.set(c.kind, (counts.get(c.kind) ?? 0) + 1);
    const shown = fit
      .filter((c) => CARDS.has(c.kind))
      .slice(0, 14)
      .map((c) => short(c.shows || c.name, 70));
    return [
      `## ${channel.id} (${channel.name}; ${fit.length} graphics: ${[...counts].map(([k, n]) => `${n} ${k}`).join(", ")})`,
      `Tags: ${channel.tags.join(", ")}.`,
      `Its videos: ${channel.looks.map((look, k) => `[${channel.packs?.[k] ?? k + 1}] ${short(look, 160)}`).join(" | ")}`,
      shown.length ? `Its graphics show: ${shown.join("; ")}.` : "",
    ]
      .filter(Boolean)
      .join("\n");
  });
  const said = [
    `Every effect and caption on this clip will come from the videos of one creator channel, the main one, so the result looks like that creator made it. A second channel fills in what the main one has no graphic for. Choose both for this clip. Go by what the clip says and how (a pitch, tips in a list, a story, a tutorial, a rant) and by what each channel's graphics show: the main channel is the one whose graphics can show most of this clip's lines with the most visual punch (full-frame takeovers, cards, charts, counters, comparisons, big cut-out words, camera moves; plain running captions are only the base) and whose look suits the subject. Judge a channel by all its videos together, not by the one that looks most like this clip; the second covers lines the main cannot and looks close enough to sit beside it. Then name the one video of the main channel, by its name in [ ], whose captions (running words, key words, numbers) and pace this clip should run in from start to end: the one whose caption treatment hits hardest and suits this speaker and frame. Answer only JSON, nothing else: {"main": "<channel id>", "aux": "<channel id>", "captions": "<video name>", "why": "<one sentence>"}.`,
    saidText(words),
    `The channels:\n\n${rows.join("\n\n")}`,
  ].join("\n\n");
  return { job: "fit", parts: [{ text: said }] };
}

/** The two channels an answer names, or a refusal that says what is wrong with it. */
export function pairOf(given: Json, ids: string[]): { main: string; aux: string; why: string } {
  const answer = objectOf(given);
  const [main, aux] = [text(answer.main), text(answer.aux)];
  if (!ids.includes(main) || !ids.includes(aux))
    throw new Refused(`"main" and "aux" are each one of: ${ids.join(", ")}.`);
  if (main === aux) throw new Refused('"main" and "aux" are two different channels.');
  return { main, aux, why: text(answer.why) };
}

/** The question that looks, among the other channels' cards, for the lines the two chosen channels cannot show. */
function borrowAsk(words: Word[], own: Component[], others: Component[], note: string): Ask {
  const row = (c: Component) => `- ${c.id}: ${short(c.shows || c.name, 130)}`;
  const said = [
    `This clip's effects come from two creator channels. Their graphics that are more than words on the shot:\n${own
      .filter((c) => !isTitle(c))
      .map(row)
      .join("\n")}`,
    `A good edit shows things, not only words: a card, a full-frame page, a chart, a counter, a split or a zoom on the lines that carry the clip. Go through the clip's lines. For each line that none of the graphics above can show as a picture, name the one graphic from the other channels below that does; its sample words and figures are rewritten to the line when it is used, so go by the kind of picture it is, and name none whose picture must be a real screenshot, logo, app screen, website or screen recording, and none whose picture is a photo or a short clip (a cutaway, a b-roll shot, a montage) unless the person asks for pictures or b-roll in their words below; its pictures are then made new for this clip. At most ${MOST_BORROWED} in all, each for a different line and no two the same kind of picture; a line the graphics above already show borrows nothing. Answer only JSON, nothing else: {"borrow": [{"id": "<graphic id>", "line": "<the clip's words it is for>"}]}.`,
    saidText(words),
    note.trim()
      ? `What the person asks for, in their words:\n${note.trim()}`
      : "The person asked for nothing in particular.",
    `The other channels' graphics:\n${others.map(row).join("\n")}`,
  ].join("\n\n");
  return { job: "fit", parts: [{ text: said }] };
}

/** The borrowed components an answer names that exist, never more than the most allowed. */
export function borrowedOf(given: Json, others: Component[]): { id: string; line: string }[] {
  const known = new Set(others.map((c) => c.id));
  const seen = new Set<string>();
  return listOf(objectOf(given).borrow)
    .filter(isObject)
    .map((one) => ({ id: text(one.id), line: text(one.line) }))
    .filter((one) => known.has(one.id) && !seen.has(one.id) && Boolean(seen.add(one.id)))
    .slice(0, MOST_BORROWED);
}

// The plan's kinds (library.ts KINDS) for what a reversed component is.
const PLAN_KIND: Record<string, string> = {
  caption: "titles: words in or over the shot",
  cover: "takeovers: the whole frame becomes something else",
  insert: "takeovers: the whole frame becomes something else",
  replace: "takeovers: the whole frame becomes something else",
  layout: "camera: the framing moves",
  split: "camera: the framing moves",
  footage_fx: "camera: the framing moves",
  transition: "camera: the framing moves",
};
const THINGS = "things: a card, an app or an object in the shot";
/** The base library's camera moves: they carry no look of their own, so every kit has them, and a gap is filled with one. */
const MOVES = ["punch-in", "camcorder-zoom", "zoom-through-cut", "glass-panel"];

export interface Chosen {
  kit: Kit;
  components: Component[];
  style: JsonObject | null;
  /** The main channel's video whose captions run over the clip, and its reversed pack's folder. */
  captions?: { id: string; folder: string } | null;
}

/** The kit for a clip: the two channels asked for, then what to borrow; a borrow that fails borrows nothing. */
export async function chooseKit(
  channels: Channel[],
  clip: { shape: Shape; speech: boolean },
  words: Word[],
  ask: <T>(label: string, question: Ask, read: (given: Json) => Promise<T>) => Promise<T>,
  note = "",
): Promise<Chosen> {
  const offered = channels
    .filter((c) => c.selectable)
    .map((channel) => ({ channel, fit: fitting(channel, clip.shape, clip.speech) }))
    .filter(({ fit }) => fit.length >= FEWEST_FIT);
  if (offered.length < 2)
    throw new Refused("Fewer than two channels have effects that fit this clip.");
  const ids = offered.map(({ channel }) => channel.id);
  const of = (id: string) => offered.find(({ channel }) => channel.id === id)!;
  const pair = await ask("kit", kitAsk(words, offered), async (given) => {
    const named = pairOf(given, ids);
    const videos = captionVideos(of(named.main).channel);
    if (!videos.size) return { ...named, captions: null };
    const captions = text(objectOf(given).captions);
    const folder = videos.get(captions);
    if (!folder)
      throw new Refused(
        `"captions" is one of ${named.main}'s videos: ${[...videos.keys()].join(", ")}.`,
      );
    return { ...named, captions: { id: captions, folder } };
  });
  const [main, aux] = [of(pair.main), of(pair.aux)];
  const own = [...main.fit, ...aux.fit];
  const others = channels
    .filter((c) => c.id !== pair.main && c.id !== pair.aux)
    .flatMap((c) =>
      fitting(c, clip.shape, clip.speech)
        .filter((one) => !isTitle(one))
        .map((one) => ({ ...one, channel: c.id })),
    );
  const borrowed = await ask("borrow", borrowAsk(words, own, others, note), async (given) =>
    borrowedOf(given, others),
  ).catch(() => []);
  const lent = borrowed.map((one) => ({ ...others.find((c) => c.id === one.id)!, line: one.line }));
  const components = [...own, ...lent];
  return {
    kit: {
      main: { id: main.channel.id, name: main.channel.name },
      aux: { id: aux.channel.id, name: aux.channel.name },
      borrowed: lent.map((one) => ({ id: one.id, channel: one.channel, line: one.line })),
      why: pair.why,
      ...(pair.captions ? { captions: pair.captions.id } : {}),
      of: Object.fromEntries([
        ...main.fit.map((c) => [c.id, main.channel.id]),
        ...aux.fit.map((c) => [c.id, aux.channel.id]),
        ...lent.map((c) => [c.id, c.channel]),
      ]),
      kinds: Object.fromEntries(components.map((c) => [c.id, PLAN_KIND[c.kind] ?? THINGS])),
    },
    components,
    style: main.channel.style ?? aux.channel.style,
    captions: pair.captions,
  };
}

/** A channel's videos whose reversed pack says how its captions run (preset.json), by name, with the pack's folder. */
function captionVideos(channel: Channel): Map<string, string> {
  const found = new Map<string, string>();
  for (const c of channel.components) {
    const folder = dirname(c.folder);
    if (c.pack && !found.has(c.pack) && existsSync(join(folder, "preset.json")))
      found.set(c.pack, folder);
  }
  return found;
}

/** The asker's question as chooseKit takes it: one job, asked again with the reason when its answer is refused. */
export const kitAsker =
  (asker: Asker, runId: string, workDir: string) =>
  <T>(label: string, question: Ask, read: (given: Json) => Promise<T>): Promise<T> =>
    asked(asker, runId, workDir, label, question, read, ASK_WITHIN_MS);

/**
 * The kit as a library at `into`: the base library's caption templates wearing the main channel's style, and only the
 * kit's components. `into` is made new each time; a folder there that is not a kit library is left alone.
 */
export function kitLibrary(base: string, chosen: Chosen, into: string): string {
  if (existsSync(into)) {
    if (!existsSync(join(into, KIT_FILE)))
      throw new Refused(`${into} is not a kit library; it is left as it is.`);
    rmSync(into, { recursive: true, force: true });
  }
  mkdirSync(into, { recursive: true });
  cpSync(join(base, "styles"), join(into, "styles"), { recursive: true, dereference: true });
  if (chosen.style) {
    const { font_files: files, from_pack: _from, ...style } = chosen.style;
    for (const file of listOf(files).map(String))
      cpSync(file, join(into, "styles", "captions", "fonts", basename(file)));
    writeFileSync(join(into, "styles", "styles.json"), JSON.stringify([style], null, 1));
  }
  if (chosen.captions)
    cpSync(chosen.captions.folder, join(into, "presets", chosen.captions.id), {
      recursive: true,
      dereference: true,
    });
  for (const c of chosen.components) {
    const folder = join(into, c.id);
    cpSync(c.folder, folder, { recursive: true, dereference: true });
    // The pick reads `what`; a reversed component says it under `why` or only in its channel's catalog.
    const meta = objectOf(JSON.parse(readFileSync(join(folder, "effect.json"), "utf8")));
    writeFileSync(
      join(folder, "effect.json"),
      JSON.stringify(
        { ...meta, what: text(meta.what) || c.shows || text(meta.why), channel_kind: c.kind },
        null,
        1,
      ),
    );
  }

  for (const id of MOVES)
    if (existsSync(join(base, id)) && !existsSync(join(into, id)))
      cpSync(join(base, id), join(into, id), { recursive: true, dereference: true });
  writeFileSync(
    join(into, "manifest.json"),
    JSON.stringify({ version: `kit-${chosen.kit.main.id}+${chosen.kit.aux.id}` }),
  );
  writeFileSync(join(into, KIT_FILE), JSON.stringify(chosen.kit, null, 1));
  return into;
}

/** The kit a library was laid out from, or null for any other library. */
export function kitOf(library: string): Kit | null {
  try {
    const given = objectOf(JSON.parse(readFileSync(join(library, KIT_FILE), "utf8")));
    const named = (value: Json | undefined) => ({
      id: text(objectOf(value).id),
      name: text(objectOf(value).name),
    });
    const pairs = (value: Json | undefined) =>
      Object.fromEntries(Object.entries(objectOf(value)).map(([k, v]) => [k, String(v)]));
    return {
      main: named(given.main),
      aux: named(given.aux),
      borrowed: listOf(given.borrowed)
        .filter(isObject)
        .map((one) => ({ id: text(one.id), channel: text(one.channel), line: text(one.line) })),
      why: text(given.why),
      of: pairs(given.of),
      kinds: pairs(given.kinds),
    };
  } catch {
    return null;
  }
}

/** Whose an effect is, as the plan's list marks it. */
export const kitTag = (kit: Kit | null, id: string): string => {
  if (!kit) return "";
  if (kit.borrowed.some((one) => one.id === id)) return " [borrowed]";
  return kit.of[id] === kit.main.id ? " [main]" : kit.of[id] === kit.aux.id ? " [second]" : "";
};

/** What the plan is told about a kit: whose video this should look like, and when the others may be used. */
export function kitText(kit: Kit | null): string {
  if (!kit) return "";
  const lent = kit.borrowed.length
    ? ` The ones marked [borrowed] were fetched from other channels for one line each and go only there: ${kit.borrowed.map((one) => `${one.id} for "${one.line}"`).join("; ")}.`
    : "";
  return [
    `The effects below are not a general library: they are the graphics of one creator's channel, ${kit.main.name}, taken from that creator's own videos, with ${kit.aux.name}'s to fill in. The video should look as if ${kit.main.name} made it, drawing on all of that channel's videos, not copying the one most like this clip: take its most striking graphics first (takeovers, cards, charts, counters, comparisons, big cut-out words, camera moves), one every three to five seconds, with its plain captions only as the base. One set of colours for the whole film: the person's brand kit if they gave one, else ${kit.main.name}'s own; every effect, borrowed ones too, is recoloured to it. of the placements marked [main] or [second], at least two of every three are marked [main]. Take one marked [second] only where no [main] effect shows what the line says. The camera moves with no mark belong to no channel and go anywhere.${lent}`,
    `The video already has its captions running under everything, so a title is for emphasis only: the hook, a key word, a number, a section's name. Choose at most three title effects for the whole clip, each for one such use, and bring the same one back every time that use comes: give every placement of one title effect the same "series" name (say "key words"), which is what lets it come back. At most one placement in three is a title.`,
    `The things, takeovers and camera moves are what make the edit: at least half of the placements. Each was made for a line of its creator's video, and its words, figures and labels are rewritten to this clip's line when it is placed, so choose one by the kind of picture it is (a list page, a price card, a comparison, a counter, a split, a zoom), not by the creator's words in it. An effect whose picture is a photo or a short clip (a cutaway, a b-roll shot, a montage, a photo pile, a film card) is used as the main channel uses it: one marked [main] where that creator's own videos cut to such a picture, and one marked [second] or [borrowed] only when the person asks for pictures or b-roll; never added just to have pictures. Its pictures are made new for this clip from its own frame, showing this speaker and what they say. One whose picture must be a real product screenshot, logo, app screen, website or screen recording cannot be made here and is not chosen. Points said one after another (first, second, third; step one, two, three) take one effect for all of them, as a series.`,
  ].join(" ");
}
