import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Effect } from "./library.js";
import type { Placed } from "./plan.js";
import type { Work } from "./work.js";

const calls = vi.hoisted(() => ({
  live: [] as unknown[],
  parts: [] as unknown[][],
  trims: 0,
  cutFrom: [] as unknown[][],
}));

vi.mock("./steps.js", () => ({
  layHere: vi.fn(async () => ({ captions: 0, live: calls.live })),
  partsOfWork: vi.fn(async () => calls.parts),
  remember: vi.fn(async () => undefined),
}));
vi.mock("./layout.js", () => ({
  madeLive: vi.fn(async (p: Placed) => ({ p, live: true, notes: [] })),
  cutoutAt: vi.fn(() => "cut.webm"),
}));
vi.mock("./clip.js", () => ({
  cutPart: vi.fn(async (...args: unknown[]) => {
    calls.trims += 1;
    calls.cutFrom.push(args.slice(0, 4));
  }),
}));
vi.mock("./placements.js", () => ({
  placements: vi.fn(async (rows: Record<string, unknown>[], work: Work) => ({
    made: rows.map((row) => ({
      id: `p${calls.parts.length + 9}`,
      effect: [...(work as unknown as { all: Map<string, Effect> }).all.values()].find(
        (e) => e.id === row.effect,
      ),
      start: row.start,
      end: row.end,
      params: {},
      slots: row.slots,
    })),
  })),
}));

const { filledGaps, withFilled } = await import("./gapFill.js");
const { titleRow } = await import("./planFill.js");

const effect = (id: string, slots: string[], min = 1.5, usual = 3): Effect =>
  ({ id, min, usual, max: 8, slots: [], meta: { text_slots: slots } }) as unknown as Effect;
const library = [
  effect("punch-in", []),
  effect("three-beat-title", ["kicker", "title-line-1"]),
  effect("glass-title", ["text"]),
];
const words = ["So", "the", "whole", "reset", "took", "nine", "days."].map((text, k) => ({
  text,
  start: 33 + k * 0.6,
  end: 33.4 + k * 0.6,
}));
// The effects left on the video are titles: a fill beside one tries a punch-in first.
const onVideo = effect("outline", ["text"]);
const on = (id: string, start: number, end: number) => ({
  p: { id, effect: onVideo, start, end },
  live: true,
  notes: [],
});

let dir = "";
const work = (): Work =>
  ({
    dir,
    all: new Map(library.map((e) => [e.id, e])),
    file: (name: string) => join(dir, name),
    has: (name: string) => {
      try {
        readFileSync(join(dir, name));
        return true;
      } catch {
        return false;
      }
    },
    write: async (name: string, value: unknown) =>
      writeFileSync(join(dir, name), JSON.stringify(value)),
    json: async (name: string) => JSON.parse(readFileSync(join(dir, name), "utf8")),
    clip: async () => ({ seconds: 49, width: 1920, height: 1080 }),
    words: async () => words,
    key: async () => [[3, 3]],
    motion: async () => ({ heads: [] }),
    effects: async () => new Map(library.map((e) => [e.id, e])),
  }) as unknown as Work;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hf-gap-title-"));
  calls.live = [on("p1", 2, 31.4), on("p2", 46.5, 49)];
  calls.parts = [];
  calls.trims = 0;
  calls.cutFrom = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("fills the seconds an effect left when its cut-out never came with a title, as no cut-out of them is made", async () => {
  const filled = await filledGaps(work());
  expect(calls.trims).toBe(0);
  expect(filled).toEqual([
    expect.objectContaining({ from: 31.4, to: 46.5, added: "glass-title", word: "reset" }),
  ]);
  expect(filled[0]?.why).toContain("no cut-out of these seconds is made");
  const plan = JSON.parse(readFileSync(join(dir, "auto-plan-1.json"), "utf8"));
  expect(plan).toEqual([
    { effect: "glass-title", start: 34.5, end: 37.5, slots: { text: "reset took nine days" } },
  ]);

  // Filled again later, the same stretch keeps one entry in filled.json.
  await filledGaps(work());
  const kept = JSON.parse(readFileSync(join(dir, "filled.json"), "utf8"));
  expect(kept.filter((one: { from: number }) => one.from === 31.4)).toHaveLength(1);
});

it("takes a title of one text line, not one already on the video, and keeps the latest entry for a stretch", () => {
  const word = words[3]!;
  expect(titleRow(31.4, 46.5, word, words, library, new Set(["glass-title"]))).toBeNull();
  expect(titleRow(31.4, 35, word, words, library, new Set())).toBeNull();
  const old = { from: 31.4, to: 46.5, added: null, start: null, end: null, word: null, why: "a" };
  const other = { ...old, from: 0, to: 12 };
  const now = { ...old, added: "glass-title", why: "b" };
  expect(withFilled([old, other], [now])).toEqual([other, now]);
});

it("passes over a title whose one text slot its template keeps as a list", () => {
  const word = words[3]!;
  const stack = {
    ...effect("serif-overlap-stack", ["words"]),
    template: `<script>const DEFAULTS = { words: [{ text: "Oh", start: 0.2 }] };</script>`,
  } as Effect;
  expect(titleRow(31.4, 46.5, word, words, [stack], new Set())).toBeNull();
  expect(titleRow(31.4, 46.5, word, words, [stack, ...library], new Set())).toEqual(
    expect.objectContaining({ effect: "glass-title", slots: { text: "reset took nine days" } }),
  );
});

it("passes over a title whose one text slot names an item of a list", () => {
  const word = words[3]!;
  const ladder = {
    ...effect("ladder-label", ["takes[].text"]),
    template: `<script>const DEFAULTS = { takes: [{ text: "the reference film's own line", start: 0 }] };</script>`,
  } as Effect;
  expect(titleRow(31.4, 46.5, word, words, [ladder], new Set())).toBeNull();
});

it("opens with a punch-in from the opening's own cut-out when the first effect is taken off", async () => {
  calls.live = [on("p2", 8.6, 20)];
  writeFileSync(join(dir, "cutout-0-8.webm"), "");
  const opening = ["Okay", "so", "here", "is", "the", "plan"].map((text, k) => ({
    text,
    start: 0.4 + k * 0.5,
    end: 0.8 + k * 0.5,
  }));
  const filled = await filledGaps({ ...work(), words: async () => opening } as unknown as Work);
  expect(filled[0]).toEqual(
    expect.objectContaining({
      from: 0,
      to: 8.6,
      added: "punch-in",
      word: "is",
      start: 1.5,
      end: 3.7,
    }),
  );
  expect(calls.cutFrom[0]?.slice(1)).toEqual([0, 1.5, 3.7]);
});
