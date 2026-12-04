import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Asker } from "./ask.js";
import type { Json } from "./json.js";
import type { Done } from "./look.js";
import type { Placed } from "./plan.js";
import type { Ask } from "./read.js";
import type { Placing } from "./steps.js";
import type { Work } from "./work.js";

const calls = vi.hoisted(() => ({
  all: [] as Placed[],
  planAsk: "",
  asks: [] as string[],
  seriesAsk: "",
  leadFails: false,
  events: [] as string[],
  series: [] as { own: string | undefined; asking: string }[],
  asked: [] as { label: string; text: string | undefined }[],
  waiting: [] as { id: string; reason: string }[],
}));

vi.mock("./seriesFit.js", async (real) => {
  const actual = await real<typeof import("./seriesFit.js")>();
  return {
    ...actual,
    askInSeries: vi.fn(
      async (
        _work: Work,
        all: Placed[],
        own: Placed | undefined,
        asking: string,
        finishedBy: Map<string, Promise<void>>,
      ) => {
        calls.series.push({ own: own?.id, asking });
        const lead = own ? actual.inSeries(all, own)?.lead : undefined;
        if (!own || !lead || lead.id === own.id) {
          calls.events.push(`${own?.id} asked`);
          return asking;
        }
        await finishedBy.get(lead.id);
        calls.events.push(`${own.id} asked`);
        return calls.seriesAsk;
      },
    ),
  };
});
vi.mock("./ask.js", () => ({
  AskError: class extends Error {},
  asked: vi.fn(
    async (
      _asker: Asker,
      _runId: string,
      _dir: string,
      label: string,
      ask: Ask,
      read: (given: Json, last: boolean) => Promise<unknown>,
    ) => {
      calls.asked.push({ label, text: ask.parts[0]?.text });
      return read("DONE", true);
    },
  ),
}));
vi.mock("./steps.js", () => ({
  bookOf: vi.fn(async () => ({})),
  cutoutStep: vi.fn(async () => ({})),
  layHere: vi.fn(async () => ({ captions: 0, live: [] })),
  layersOf: vi.fn(() => ({ type: "layers", captions: 0, effects: [] })),
  partsBegun: vi.fn(async () => ({ asks: calls.asks.map((file) => Promise.resolve(file)) })),
  planned: vi.fn(async () => calls.all),
  placeStep: vi.fn(async (_work: Work, _file: string, k: number | null): Promise<Placing> => {
    const p = calls.all[(k ?? 1) - 1]!;
    if (k === 1) {
      await new Promise((done) => setTimeout(done, 30));
      if (calls.leadFails) {
        calls.events.push(`${p.id} failed`);
        throw new Error("the page broke");
      }
    }
    calls.events.push(`${p.id} placed`);
    return {
      layers: { type: "layers", captions: 0, effects: [] },
      placed: [{ p, live: true, notes: [] }],
      cutouts: [],
      dropped: [],
    };
  }),
}));
vi.mock("./effectLoop.js", () => ({
  actionOf: vi.fn(() => ({ done: true })),
  answered: vi.fn(() => ""),
  lastGate: vi.fn(async () => []),
  loopOn: vi.fn(async () => ({})),
}));
vi.mock("./cutouts.js", () => ({
  CUTOUT_WAIT_MS: 60_000,
  Cutouts: class {
    of() {
      return new Promise<string>(() => {});
    }
    opening() {
      return Promise.resolve("");
    }
    stop() {}
  },
}));
vi.mock("./cutoutWait.js", () => ({
  CUTOUT_WAIT_MS: 60_000,
  afterPick: (pick: unknown) => pick,
  byStart: <T>(all: T[]) => all,
  inTime: <T>(made: Promise<T>) => made,
  lateReason: "late",
  withoutCutouts: vi.fn(async () => ({ type: "layers", captions: 0, effects: [] })),
}));
vi.mock("./look.js", () => ({
  finishStep: vi.fn(
    async (_work: Work, waiting: { id: string; reason: string }[] = []): Promise<Done> => {
      calls.waiting = waiting;
      return {
        type: "done",
        captions: 0,
        effects: [],
        left_out: [],
        run_id: "run-1",
        library_version: null,
        library_serial: null,
      };
    },
  ),
}));
vi.mock("./fitApply.js", () => ({ appliedAnswer: vi.fn(async () => undefined) }));
vi.mock("./captionsChosen.js", () => ({ captionsChosen: vi.fn(async () => false) }));
vi.mock("./layoutKept.js", () => ({ keptLayout: vi.fn(() => ({})), LAYOUT_FILE: "layout.json" }));
vi.mock("./editFit.js", () => ({ SKIPPED: "the words in its seconds do not carry it" }));
vi.mock("./plan.js", () => ({ cutOutOf: vi.fn(() => []) }));
vi.mock("./pick.js", () => ({
  PICKED_FILE: "picked.json",
  momentsOf: vi.fn(() => []),
  pickedOf: vi.fn(() => null),
}));
vi.mock("./read.js", () => ({
  readStep: vi.fn(async () => ({ ask: calls.planAsk, seconds: 10 })),
}));

const { run } = await import("./run.js");

const placed = (id: string, start: number) =>
  ({
    id,
    effect: { id: "step-card", slots: [] },
    series: "steps",
    start,
    end: start + 1.5,
    params: {},
    slots: {},
  }) as unknown as Placed;

const workIn = (dir: string) =>
  ({
    dir,
    state: { run_id: "run-1", project: dir },
    file: (name: string) => join(dir, name),
    write: async (name: string, value: unknown) =>
      writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value)),
    clip: async () => ({ path: join(dir, "clip.mp4"), seconds: 10 }),
    words: async () => [],
    onStatus: () => {},
    timed: async <T>(_stage: string, go: () => Promise<T>) => go(),
    startedAt: async () => 0,
    has: () => false,
  }) as unknown as Work;

const asker = {} as unknown as Asker;
const options = { look: false, layoutCheck: false };

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hf-run-series-"));
  const askText = (job: string, text: string) => JSON.stringify({ job, parts: [{ text }] });
  writeFileSync(join(root, "plan-ask.json"), askText("plan", "plan"));
  writeFileSync(join(root, "fit-ask-1.json"), askText("fit", "fit p1"));
  writeFileSync(join(root, "fit-ask-2.json"), askText("fit", "fit p2"));
  writeFileSync(join(root, "fit-ask-2-series.json"), askText("fit", "fit p2 like p1"));
  writeFileSync(join(root, "parts.json"), JSON.stringify([[{ id: "p1" }], [{ id: "p2" }]]));
  Object.assign(calls, {
    all: [placed("p1", 1), placed("p2", 5)],
    planAsk: join(root, "plan-ask.json"),
    asks: [join(root, "fit-ask-1.json"), join(root, "fit-ask-2.json")],
    seriesAsk: join(root, "fit-ask-2-series.json"),
    leadFails: false,
    events: [],
    series: [],
    asked: [],
    waiting: [],
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("asks the second item of a series only once the first item's fit has finished", async () => {
  await run(workIn(root), asker, () => {}, options);

  expect(calls.series).toEqual([
    { own: "p1", asking: calls.asks[0] },
    { own: "p2", asking: calls.asks[1] },
  ]);
  expect(calls.events).toEqual(["p1 asked", "p1 placed", "p2 asked", "p2 placed"]);
  expect(calls.asked.map((one) => one.label)).toEqual(["plan", "fit 1", "fit 2"]);
  expect(calls.asked.find((one) => one.label === "fit 2")?.text).toBe("fit p2 like p1");
});

it("still asks the second item when the first item's page could not be edited", async () => {
  calls.leadFails = true;
  await run(workIn(root), asker, () => {}, options);

  expect(calls.events).toEqual(["p1 asked", "p1 failed", "p2 asked", "p2 placed"]);
  expect(calls.waiting.map((one) => one.id)).toEqual(["p1"]);
  expect(calls.waiting[0]?.reason).toBe("its page could not be edited: the page broke");
});
