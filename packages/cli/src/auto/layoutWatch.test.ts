import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Checked, Finding } from "./layoutCheck.js";
import type { Placed } from "./plan.js";
import type { Work } from "./work.js";

// What each look at an effect finds, one entry per look, by effect: the looks come in batches as effects arrive.
const calls = vi.hoisted(() => ({
  seen: {} as Record<string, Finding[][]>,
  checked: [] as string[][],
  remade: [] as string[],
  dropped: [] as { id: string; reason: string }[],
  filled: [] as boolean[],
}));

vi.mock("./layoutCheck.js", async (real) => ({
  ...(await real<typeof import("./layoutCheck.js")>()),
  checkLayout: vi.fn(async (_project: string, moments: { id: string }[]): Promise<Checked> => {
    calls.checked.push(moments.map((one) => one.id));
    const found = moments.flatMap((one) => calls.seen[one.id]?.shift() ?? []);
    return { found, ms: { bundle: 0, open: 0, look: 0 } };
  }),
}));
vi.mock("./gapFill.js", () => ({
  filledGaps: vi.fn(async () => void calls.filled.push(true)),
}));
vi.mock("./layout.js", () => ({
  madeLive: vi.fn(async (p: Placed) => void calls.remade.push(p.id)),
}));
vi.mock("./look.js", () => ({
  FACE_COVERED: 0.012,
  coveredIn: vi.fn(async () => 0),
  dropFromHere: vi.fn(async (_work: Work, dropped: { id: string; reason: string }[]) => {
    calls.dropped.push(...dropped);
  }),
}));

const effect = (id: string): Placed =>
  ({
    id,
    effect: { id: "bar-chart-pop", slots: [] },
    start: 1,
    end: 3,
    params: {},
    slots: {},
  }) as unknown as Placed;
const live = ["p1", "p2", "p3"].map(effect);
vi.mock("./steps.js", () => ({
  layHere: vi.fn(async () => ({
    captions: 0,
    live: live.map((p) => ({ p, live: true, notes: [] })),
  })),
  partsOfWork: vi.fn(async () => [live.map((p) => ({ id: p.id }))]),
  editContextOf: vi.fn(async () => async () => ({
    words: "",
    face: "",
    frame: { width: 1080, height: 1920 },
    style: null,
  })),
}));

const { LayoutWatch } = await import("./layoutWatch.js");

let dir = "";
const workAt = (folder: string): Work =>
  ({
    dir: folder,
    state: { project: folder },
    file: (name: string) => join(folder, name),
    has: (name: string) => {
      try {
        readFileSync(join(folder, name));
        return true;
      } catch {
        return false;
      }
    },
    write: async (name: string, value: unknown) =>
      writeFileSync(join(folder, name), typeof value === "string" ? value : JSON.stringify(value)),
    json: async (name: string) => JSON.parse(readFileSync(join(folder, name), "utf8")),
    timed: async <T>(_stage: string, run: () => Promise<T>) => run(),
    clip: async () => ({ width: 1080, height: 1920 }),
    motion: async () => ({ heads: [] }),
    words: async () => [],
  }) as unknown as Work;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hf-layout-watch-"));
  calls.seen = {};
  calls.checked = [];
  calls.remade = [];
  calls.dropped = [];
  calls.filled = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const out = (id: string, text: string): Finding => ({
  id,
  at: 2,
  code: "out_of_place",
  kind: "canvas_overflow",
  text,
  selector: `#${id}-text`,
});

const looksAt = (id: string) => calls.checked.filter((batch) => batch.includes(id)).length;

const face = (id: string): Finding => ({
  id,
  at: 2,
  code: "face",
  kind: "it is drawn over the face, 30% of it",
  text: "",
});
const past = (id: string, over: Finding["over"]): Finding => ({
  ...out(id, "wide"),
  over,
  frame: true,
});

const fixesOf = (kept: { fixes: Record<string, { tried: string[]; outcome: string }> }) =>
  Object.fromEntries(
    Object.entries(kept.fixes).map(([id, one]) => [id, [one.tried.join(", "), one.outcome]]),
  );

it("puts right in code what it can before it asks the fit, and asks only for what code could not", async () => {
  calls.seen = {
    p1: [[{ id: "p1", at: 2, code: "over_captions", kind: "content_overlap", text: "c" }]],
    p2: [[past("p2", { right: 40 })], []],
    p3: [[out("p3", "far")], [out("p3", "far")], [out("p3", "far")], [out("p3", "far")]],
  };
  const asked: string[] = [];
  const watch = new LayoutWatch(workAt(dir), async (again) => {
    asked.push(again.id);
    return true;
  });
  watch.look(["p1", "p2"]);
  watch.look(["p3"]);
  const done = await watch.done();

  expect(asked).toEqual(["p3"]);
  // p1 is looked at once more with the captions moved to the bottom, where they clear its words.
  expect([looksAt("p1"), looksAt("p2"), looksAt("p3")]).toEqual([2, 2, 4]);
  expect(done.dropped.map((one) => one.id)).toEqual(["p3"]);
  expect(calls.dropped[0]?.reason).toContain('"far" canvas_overflow');
  expect(calls.filled).toEqual([true]);
  const kept = JSON.parse(readFileSync(join(dir, "layout.json"), "utf8"));
  expect(kept.moved).toEqual({ p1: "low" });
  expect(kept.quiet).toEqual([]);
  expect(kept.styled).toEqual({
    p2: ["#p2-text { translate: -64px 0px; }"],
    p3: ["#p3-text { zoom: 0.65; }"],
  });
  expect(fixesOf(kept)).toEqual({
    p2: ["moved", "fixed"],
    p3: ["shrunk 0.8, shrunk 0.65, asked the fit, taken off", "taken off"],
  });
  expect(kept.pending).toEqual({});
});

it("asks the fit at once for an effect over the face, notes text a little past its box, and records a failed look", async () => {
  calls.seen = {
    p1: [
      [
        {
          ...out("p1", "30"),
          kind: "spills 21 px past the right of the box it sits in",
          over: { right: 21 },
          inFrame: true,
          line: 100,
        },
      ],
    ],
    p2: [[face("p2")], []],
  };
  const asked: string[] = [];
  const watch = new LayoutWatch(workAt(dir), async (again) => {
    asked.push(again.id);
    return true;
  });
  watch.look(["p1", "p2"]);
  expect((await watch.done()).dropped).toEqual([]);
  expect(asked).toEqual(["p2"]);
  expect(calls.filled).toEqual([]);
  expect([looksAt("p1"), looksAt("p2")]).toEqual([1, 2]);
  expect(calls.remade).toEqual([]);
  let kept = JSON.parse(readFileSync(join(dir, "layout.json"), "utf8"));
  expect(fixesOf(kept)).toEqual({ p1: ["noted", "noted"], p2: ["asked the fit", "fixed"] });

  const { checkLayout } = await import("./layoutCheck.js");
  vi.mocked(checkLayout).mockRejectedValueOnce(new Error("the page never became ready to check"));
  const broken = new LayoutWatch(workAt(dir), async () => true);
  broken.look(["p1"]);
  expect((await broken.done()).dropped).toEqual([]);
  kept = JSON.parse(readFileSync(join(dir, "layout.json"), "utf8"));
  expect(kept.not_checked).toEqual([{ id: "p1", why: "the page never became ready to check" }]);
});

it("stops the run on an account error from the fit, instead of taking the effect off as not fitting", async () => {
  const { AskError } = await import("./ask.js");
  calls.seen = { p2: [[face("p2")]] };
  const watch = new LayoutWatch(workAt(dir), async () => {
    throw new AskError("insufficient_credits", "out of credits");
  });
  watch.look(["p2"]);
  await expect(watch.done()).rejects.toThrow("out of credits");
  expect(calls.dropped).toEqual([]);
});

it("hands a page that asks off its origin to the gate, instead of noting it as not checked", async () => {
  const { OffOrigin } = await import("./sameOrigin.js");
  const { checkLayout } = await import("./layoutCheck.js");
  vi.mocked(checkLayout).mockRejectedValueOnce(
    new OffOrigin("the page asked for http://127.0.0.2/x, so the edit is not kept"),
  );
  const watch = new LayoutWatch(workAt(dir), null);
  watch.look(["p1"]);
  await expect(watch.done()).rejects.toBeInstanceOf(OffOrigin);
  expect(calls.dropped).toEqual([]);
});

const over = (id: string, move?: { x: number; y: number }): Finding => ({
  id,
  at: 2,
  code: "overlap",
  kind: 'is drawn over its words "Then I hit", 40% of them',
  text: "03",
  selector: "#n5",
  fraction: 0.4,
  ...(move ? { move } : {}),
});

it("moves words off the effect's own words, then makes them smaller, and takes the effect off without asking the fit", async () => {
  calls.seen = {
    p1: [[over("p1", { x: 0, y: 120 })], []],
    p2: [[over("p2", { x: -40, y: 0 })], [over("p2")], [over("p2")]],
  };
  const asked: string[] = [];
  const watch = new LayoutWatch(workAt(dir), async (again) => {
    asked.push(again.id);
    return true;
  });
  watch.look(["p1", "p2"]);
  const done = await watch.done();

  expect(asked).toEqual([]);
  expect(done.dropped.map((one) => one.id)).toEqual(["p2"]);
  expect(calls.dropped[0]?.reason).toContain('"03" is drawn over its words "Then I hit"');
  expect(calls.filled).toEqual([true]);
  const kept = JSON.parse(readFileSync(join(dir, "layout.json"), "utf8"));
  expect(kept.styled).toEqual({
    p1: ["#n5 { translate: 0px 120px; }"],
    p2: ["#n5 { translate: -40px 0px; }", "#n5 { zoom: 0.65; }"],
  });
  expect(fixesOf(kept)).toEqual({
    p1: ["moved", "fixed"],
    p2: ["moved, shrunk 0.65, taken off", "taken off"],
  });
});

it("gives an effect wearing the video's fonts its own back when it still spills at its smallest, then looks again", async () => {
  const wide = {
    ...out("p1", "NO APP."),
    kind: "spills 276 px past the right of the box",
    over: { right: 276 },
  };
  calls.seen = { p1: [[wide], [wide], [wide], []] };
  const first = live[0]!;
  const params = first.params;
  first.params = { "--font-display": "Inter", "--ink": "#ffffff" };
  try {
    const watch = new LayoutWatch(workAt(dir), async () => true);
    watch.look(["p1"]);
    expect((await watch.done()).dropped).toEqual([]);
  } finally {
    first.params = params;
  }
  expect(looksAt("p1")).toBe(4);
  const kept = JSON.parse(readFileSync(join(dir, "layout.json"), "utf8"));
  expect(kept.own_fonts).toEqual(["p1"]);
  expect(fixesOf(kept)).toEqual({ p1: ["shrunk 0.8, shrunk 0.65, own fonts", "fixed"] });
});
