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
  filled: [] as boolean[],
}));

vi.mock("./layoutCheck.js", async (real) => ({
  ...(await real<typeof import("./layoutCheck.js")>()),
  checkLayout: vi.fn(async (_project: string, moments: { id: string }[]): Promise<Checked> => {
    calls.checked.push(moments.map((one) => one.id));
    return { found: calls.checks.shift() ?? [], ms: { bundle: 0, open: 0, look: 0 } };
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

const past = (id: string, over: Finding["over"]): Finding => ({
  ...out(id, "wide"),
  over,
  frame: true,
});
const spill = (id: string, by: number): Finding => ({
  ...out(id, "30"),
  kind: `spills ${by} px past the right of the box it sits in`,
  over: { right: by },
  inFrame: true,
  line: 100,
});

it("as two steps: code puts right what it can first, the fit is asked for the rest, and each way is kept", async () => {
  const { layoutAgainStep, layoutFirstStep } = await import("./layoutFix.js");
  calls.checks = [
    [spill("p1", 20), past("p2", { right: 40 }), out("p3", "far")],
    [out("p3", "far")],
    [out("p3", "far")],
    [out("p3", "far")],
  ];
  const asks = await layoutFirstStep(workAt(dir));

  expect(asks.map((one) => one.id)).toEqual(["p3"]);
  expect(calls.checked).toEqual([["p1", "p2", "p3"], ["p2", "p3"], ["p3"]]);
  expect(JSON.parse(readFileSync(join(dir, "layout-ask-p3.json"), "utf8"))).toEqual({
    job: "fit",
    parts: [{ text: "p3" }],
  });
  let kept = JSON.parse(readFileSync(join(dir, "layout.json"), "utf8"));
  expect(Object.keys(kept.pending)).toEqual(["p3"]);
  expect(kept.styled).toEqual({
    p2: ["#p2-text { translate: -64px 0px; }"],
    p3: ["#p3-text { zoom: 0.65; }"],
  });
  expect(kept.noted).toEqual({ p1: ['"30" spills 20 px past the right of the box it sits in'] });

  const done = await layoutAgainStep(workAt(dir));
  expect(calls.checked.at(-1)).toEqual(["p3"]);
  expect(done.dropped.map((one) => one.id)).toEqual(["p3"]);
  kept = JSON.parse(readFileSync(join(dir, "layout.json"), "utf8"));
  expect(kept.pending).toEqual({});
  expect(
    Object.fromEntries(
      Object.entries(kept.fixes as Record<string, { tried: string[]; outcome: string }>).map(
        ([id, one]) => [id, [one.tried.join(", "), one.outcome]],
      ),
    ),
  ).toEqual({
    p1: ["noted", "noted"],
    p2: ["moved", "fixed"],
    p3: ["shrunk 0.8, shrunk 0.65, asked the fit, taken off", "taken off"],
  });
  expect(await layoutAgainStep(workAt(dir))).toEqual({ dropped: [] });
});
