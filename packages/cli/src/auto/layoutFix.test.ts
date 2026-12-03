import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Checked, Finding } from "./layoutCheck.js";
import type { Placed } from "./plan.js";
import type { Work } from "./work.js";

const calls = vi.hoisted(() => ({
  checks: [] as Finding[][],
  checked: [] as string[][],
  remade: [] as string[],
  dropped: [] as { id: string; reason: string }[],
}));

vi.mock("./layoutCheck.js", async (real) => ({
  ...(await real<typeof import("./layoutCheck.js")>()),
  checkLayout: vi.fn(async (_project: string, moments: { id: string }[]): Promise<Checked> => {
    calls.checked.push(moments.map((one) => one.id));
    return { found: calls.checks.shift() ?? [], ms: { bundle: 0, open: 0, look: 0 } };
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

const { layoutStep } = await import("./layoutFix.js");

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
    clip: async () => ({ width: 1080, height: 1920 }),
    motion: async () => ({ heads: [] }),
  }) as unknown as Work;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hf-layout-fix-"));
  calls.checks = [];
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

it("quiets captions, asks the fit once, shrinks what is still out, and takes off what shrinking did not fix", async () => {
  calls.checks = [
    [
      { id: "p1", at: 2, code: "over_captions", kind: "content_overlap", text: "c" },
      { id: "p3", at: 2, code: "over_captions", kind: "content_overlap", text: "c" },
      out("p2", "wide"),
      out("p3", "far"),
    ],
    [out("p2", "wide")],
    [out("p3", "far")],
  ];
  const asked: string[] = [];
  const done = await layoutStep(workAt(dir), async (again) => {
    asked.push(again.id);
    return again.id === "p2";
  });

  expect(asked.sort()).toEqual(["p2", "p3"]);
  expect(calls.checked).toEqual([["p1", "p2", "p3"], ["p2"], ["p2", "p3"]]);
  expect(calls.remade.sort()).toEqual(["p2", "p3"]);
  expect(done.dropped.map((one) => one.id)).toEqual(["p3"]);
  expect(calls.dropped[0]?.reason).toContain('"far" canvas_overflow');
  const kept = JSON.parse(readFileSync(join(dir, "layout.json"), "utf8"));
  expect(kept.quiet).toEqual(["p1"]);
  expect(kept.styled).toEqual({ p2: ["#p2-text { zoom: 0.8; }"], p3: ["#p3-text { zoom: 0.8; }"] });
});

it("stops the run on an account error from the fit, instead of taking the effect off as not fitting", async () => {
  const { AskError } = await import("./ask.js");
  calls.checks = [[out("p2", "wide")]];
  await expect(
    layoutStep(workAt(dir), async () => {
      throw new AskError("insufficient_credits", "out of credits");
    }),
  ).rejects.toThrow("out of credits");
  expect(calls.dropped).toEqual([]);
});

it("as two steps: the first writes the asks and what is pending, the second checks them all again", async () => {
  const { layoutAgainStep, layoutFirstStep } = await import("./layoutFix.js");
  calls.checks = [[out("p2", "wide"), out("p3", "far")], [out("p3", "far")], [out("p3", "far")]];
  const asks = await layoutFirstStep(workAt(dir));

  expect(asks.map((one) => one.id)).toEqual(["p2", "p3"]);
  expect(JSON.parse(readFileSync(join(dir, "layout-ask-p2.json"), "utf8"))).toEqual({
    job: "fit",
    parts: [{ text: "p2" }],
  });
  expect(Object.keys(JSON.parse(readFileSync(join(dir, "layout.json"), "utf8")).pending)).toEqual([
    "p2",
    "p3",
  ]);

  const done = await layoutAgainStep(workAt(dir));
  expect(calls.checked).toEqual([["p1", "p2", "p3"], ["p2", "p3"], ["p3"]]);
  expect(done.dropped.map((one) => one.id)).toEqual(["p3"]);
  const kept = JSON.parse(readFileSync(join(dir, "layout.json"), "utf8"));
  expect(kept.pending).toEqual({});
  expect(kept.shrunk).toEqual(["p3"]);
  expect(await layoutAgainStep(workAt(dir))).toEqual({ dropped: [] });
});
