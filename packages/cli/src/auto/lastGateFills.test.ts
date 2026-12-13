import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { Bounded } from "./layoutBounds.js";
import type { Checked, Finding } from "./layoutCheck.js";
import type { Placed } from "./plan.js";
import type { Work } from "./work.js";

const calls = vi.hoisted(() => ({
  found: [] as Finding[],
  wide: new Set<string>(),
  filled: 0,
  effect: (id: string) =>
    ({
      id,
      effect: { id: "lower-third", slots: [] },
      start: 1,
      end: 3,
      params: {},
      slots: {},
    }) as unknown as Placed,
}));

vi.mock("./layoutFix.js", async (real) => ({
  ...(await real<typeof import("./layoutFix.js")>()),
  placedNow: vi.fn(async () => [calls.effect(calls.filled ? "f1" : "p1")]),
  checkedNow: vi.fn(
    async (): Promise<Checked> => ({ found: calls.found, ms: { bundle: 0, open: 0, look: 0 } }),
  ),
  captionsAway: vi.fn(async () => undefined),
  saved: vi.fn(async () => undefined),
  restyled: vi.fn(async () => undefined),
}));
vi.mock("./layoutWatch.js", () => ({
  LayoutWatch: class {
    look() {}
    async done() {
      return { dropped: [] };
    }
  },
}));
vi.mock("./layoutBounds.js", async (real) => ({
  ...(await real<typeof import("./layoutBounds.js")>()),
  fixedBounds: vi.fn(
    async (_project: string, effects: { id: string }[]): Promise<Bounded> => ({
      rules: new Map(),
      out: new Map(
        effects
          .filter((p) => calls.wide.has(p.id))
          .map((p): [string, { text: string; px: number }] => [p.id, { text: "WIDE", px: 40 }]),
      ),
      crowded: new Map(),
      brief: new Map(),
    }),
  ),
}));
vi.mock("./output.js", async (real) => ({
  ...(await real<typeof import("./output.js")>()),
  folderIn: vi.fn((_root: string, dir: string) => dir),
}));
vi.mock("./look.js", () => ({
  FACE_COVERED: 0.012,
  coveredIn: vi.fn(async () => 0),
  dropFromHere: vi.fn(async () => undefined),
}));
vi.mock("./gapFill.js", () => ({
  filledGaps: vi.fn(async () => void (calls.filled += 1)),
}));
vi.mock("./steps.js", () => ({
  layHere: vi.fn(async () => ({ captions: 0, live: [] })),
}));

const { lastGate } = await import("./effectLoop.js");

const work = {
  dir: "/work",
  state: { project: "/work/project" },
  file: (name: string) => join("/work", name),
  has: () => false,
  timed: async <T>(_stage: string, run: () => Promise<T>) => run(),
} as unknown as Work;

it("takes off a fill drawn over more than half the head", async () => {
  calls.wide = new Set(["p1"]);
  calls.found = [
    { id: "f1", at: 2, code: "face", fraction: 0.6, kind: "it is drawn over the face", text: "" },
  ];
  const dropped = await lastGate(work);
  expect(dropped.map((one) => one.id)).toEqual(["p1", "f1"]);
  expect(dropped[1]?.reason).toContain("over the face");
});
