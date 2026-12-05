import { expect, it, vi } from "vitest";
import type { Placed } from "./plan.js";
import type { Work } from "./work.js";

const calls = vi.hoisted(() => ({ live: [] as unknown[] }));

vi.mock("./layout.js", async (real) => ({
  ...(await real<typeof import("./layout.js")>()),
  madeLive: vi.fn(async (p: unknown) => {
    calls.live.push(p);
    if (calls.live.length === 1) throw new Error("the page did not bundle");
    return { p, live: true, notes: [] };
  }),
}));
vi.mock("./placements.js", async (real) => ({
  ...(await real<typeof import("./placements.js")>()),
  placements: vi.fn(async (rows: unknown[]) => ({
    made: rows.map(() => ({ id: "p1" })),
    given: {},
  })),
}));
vi.mock("./parts.js", async (real) => ({
  ...(await real<typeof import("./parts.js")>()),
  partsOfWork: vi.fn(async () => [[{ id: "p1" }]]),
  closingOf: vi.fn(async () => null),
}));

const { appliedAnswer } = await import("./fitApply.js");

const TEMPLATE = "<div><h1>Sample words</h1></div>";

it("puts the page and the row back when the edited effect cannot be made live", async () => {
  const p = {
    id: "p1",
    effect: { id: "lower-third", template: TEMPLATE },
    start: 1,
    end: 3,
  } as unknown as Placed;
  const rows = [{ effect: "lower-third", start: 1, end: 3, params: {}, slots: {} }];
  const writes: [string, unknown][] = [];
  const work = {
    has: (name: string) => name === "auto-plan-1.json",
    json: async () => rows,
    write: async (name: string, value: unknown) => void writes.push([name, value]),
  } as unknown as Work;

  const why = await appliedAnswer(work, p, {
    params: null,
    edits: [{ old: "Sample words", new: "What they said" }],
  });

  expect(why).toBe("the page did not bundle");
  const pages = writes.filter(([name]) => name === "edit-p1.html").map(([, value]) => value);
  expect(pages).toEqual(["<div><h1>What they said</h1></div>", TEMPLATE]);
  expect(writes.filter(([name]) => name === "auto-plan-1.json").at(-1)?.[1]).toEqual(rows);
  expect(calls.live).toHaveLength(2);
  expect(calls.live[1]).toBe(p);
});

it("hands back why, and writes nothing, when a fit's values cannot play in a cut-out effect, whose end stays", async () => {
  const p = {
    id: "p656",
    effect: {
      id: "comment-drop",
      slots: ["main", "main_matte"],
      template: `<div>Post</div><script>const DEFAULTS = { reply_words: [{ text: "Hi", t: 1 }] };</script>`,
    },
    start: 65.6,
    end: 68.6,
  } as unknown as Placed;
  const rows = [{ effect: "comment-drop", start: 65.6, end: 68.6, params: {}, slots: {} }];
  const writes: string[] = [];
  const work = {
    has: (name: string) => name === "auto-plan-1.json",
    json: async () => rows,
    write: async (name: string) => void writes.push(name),
  } as unknown as Work;

  const why = await appliedAnswer(work, p, {
    params: { hit_s: 2.16, post_s: 3.4, reply_words: "Sending the list." },
    edits: [],
  });

  expect(why).toBe(
    "reply_words is a list of {text, t} in this effect, as its own value is; text was given; " +
      "post_s 3.4 s is past the effect's end at 3 s: every time counts from its own start and falls within 0 to 3 s",
  );
  expect(writes).toEqual([]);
});
