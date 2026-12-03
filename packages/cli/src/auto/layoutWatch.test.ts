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
}));

vi.mock("./layoutCheck.js", async (real) => ({
  ...(await real<typeof import("./layoutCheck.js")>()),
  checkLayout: vi.fn(async (_project: string, moments: { id: string }[]): Promise<Checked> => {
    calls.checked.push(moments.map((one) => one.id));
    const found = moments.flatMap((one) => calls.seen[one.id]?.shift() ?? []);
    return { found, ms: { bundle: 0, open: 0, look: 0 } };
  }),
}));
vi.mock("./layout.js", () => ({
  madeLive: vi.fn(async (p: Placed) => void calls.remade.push(p.id)),
}));
vi.mock("./look.js", () => ({
  FACE_COVERED: 0.012,
  coveredIn: vi.fn(async () => 0),
  againOf: vi.fn(async (_work: Work, id: string) => ({
    part: 1,
    ask: { job: "fit", parts: [{ text: id }] },
  })),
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
  }) as unknown as Work;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hf-layout-watch-"));
  calls.seen = {};
  calls.checked = [];
  calls.remade = [];
  calls.dropped = [];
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

it("looks at each effect as it comes, and again only at one that changed", async () => {
  calls.seen = {
    p1: [[{ id: "p1", at: 2, code: "over_captions", kind: "content_overlap", text: "c" }]],
    p2: [[out("p2", "wide")], []],
    p3: [[out("p3", "far")], [out("p3", "far")]],
  };
  const asked: string[] = [];
  const watch = new LayoutWatch(workAt(dir), async (again) => {
    asked.push(again.id);
    return again.id === "p2";
  });
  watch.look(["p1", "p2"]);
  watch.look(["p3"]);
  const done = await watch.done();

  expect(asked.sort()).toEqual(["p2", "p3"]);
  expect([looksAt("p1"), looksAt("p2"), looksAt("p3")]).toEqual([1, 2, 2]);
  expect(calls.remade).toEqual(["p3"]);
  expect(done.dropped.map((one) => one.id)).toEqual(["p3"]);
  expect(calls.dropped[0]?.reason).toContain('"far" canvas_overflow');
  const kept = JSON.parse(readFileSync(join(dir, "layout.json"), "utf8"));
  expect(kept.quiet).toEqual(["p1"]);
  expect(kept.styled).toEqual({ p3: ["#p3-text { zoom: 0.8; }"] });
  expect(kept.pending).toEqual({});
});

it("keeps an effect the shrink put right, and records the effects a failed look could not check", async () => {
  calls.seen = { p2: [[out("p2", "wide")], [out("p2", "wide")], []] };
  const watch = new LayoutWatch(workAt(dir), async () => true);
  watch.look(["p2"]);
  expect((await watch.done()).dropped).toEqual([]);
  expect(looksAt("p2")).toBe(3);
  expect(calls.remade).toEqual(["p2"]);

  const { checkLayout } = await import("./layoutCheck.js");
  vi.mocked(checkLayout).mockRejectedValueOnce(new Error("the page never became ready to check"));
  const broken = new LayoutWatch(workAt(dir), async () => true);
  broken.look(["p1"]);
  expect((await broken.done()).dropped).toEqual([]);
  const kept = JSON.parse(readFileSync(join(dir, "layout.json"), "utf8"));
  expect(kept.not_checked).toEqual([{ id: "p1", why: "the page never became ready to check" }]);
});

it("stops the run on an account error from the fit, instead of taking the effect off as not fitting", async () => {
  const { AskError } = await import("./ask.js");
  calls.seen = { p2: [[out("p2", "wide")]] };
  const watch = new LayoutWatch(workAt(dir), async () => {
    throw new AskError("insufficient_credits", "out of credits");
  });
  watch.look(["p2"]);
  await expect(watch.done()).rejects.toThrow("out of credits");
  expect(calls.dropped).toEqual([]);
});
