import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { Bounded } from "./layoutBounds.js";
import type { Checked, Finding } from "./layoutCheck.js";
import type { Kept } from "./layoutFix.js";
import type { Placed } from "./plan.js";
import type { Work } from "./work.js";

const calls = vi.hoisted(() => ({
  live: [] as Placed[],
  found: [] as Finding[],
  saved: [] as Kept[],
  dropped: [] as { id: string; reason: string }[],
  filled: 0,
}));

vi.mock("./layoutFix.js", async (real) => ({
  ...(await real<typeof import("./layoutFix.js")>()),
  placedNow: vi.fn(async () => calls.live),
  checkedNow: vi.fn(
    async (): Promise<Checked> => ({
      found: calls.found,
      ms: { bundle: 0, open: 0, look: 0 },
    }),
  ),
  captionsAway: vi.fn(async () => undefined),
  saved: vi.fn(async (_work: Work, kept: Kept) => void calls.saved.push(structuredClone(kept))),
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
    async (): Promise<Bounded> => ({
      rules: new Map(),
      out: new Map(),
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
  dropFromHere: vi.fn(async (_work: Work, dropped: { id: string; reason: string }[]) => {
    calls.dropped.push(...dropped);
  }),
}));
vi.mock("./gapFill.js", () => ({
  filledGaps: vi.fn(async () => void (calls.filled += 1)),
}));
vi.mock("./steps.js", () => ({
  layHere: vi.fn(async () => ({ captions: 0, live: [] })),
}));

const { lastGate } = await import("./effectLoop.js");

const effect = (id: string): Placed =>
  ({
    id,
    effect: { id: "lower-third", slots: [] },
    start: 1,
    end: 3,
    params: {},
    slots: {},
  }) as unknown as Placed;

const face = (id: string, fraction: number): Finding => ({
  id,
  at: 2,
  code: "face",
  fraction,
  kind: `it is drawn over the face, ${Math.round(fraction * 100)}% of it`,
  text: "",
});

const work = {
  dir: "/work",
  state: { project: "/work/project" },
  file: (name: string) => join("/work", name),
  has: () => false,
  timed: async <T>(_stage: string, run: () => Promise<T>) => run(),
} as unknown as Work;

it("takes off an effect over more than half the head and keeps one over less", async () => {
  calls.live = [effect("p1"), effect("p2")];
  calls.found = [face("p1", 0.6), face("p2", 0.3)];
  const dropped = await lastGate(work);

  expect(dropped.map((one) => one.id)).toEqual(["p1"]);
  expect(dropped[0]?.reason).toContain("on screen, it is drawn over the face, 60% of it");
  expect(calls.dropped.map((one) => one.id)).toEqual(["p1"]);
  expect(calls.filled).toBe(1);
  expect(calls.saved[0]?.dropped?.map((one) => one.id)).toEqual(["p1"]);
});
