import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Work } from "./work.js";

const calls = vi.hoisted(() => ({ order: [] as string[], dropped: [] as unknown[] }));
vi.mock("./look.js", () => ({
  dropFromHere: vi.fn(async (_work: Work, gone: unknown[]) => {
    calls.order.push("drop");
    calls.dropped.push(...gone);
  }),
}));
vi.mock("./gapFill.js", () => ({
  filledGaps: vi.fn(async () => {
    calls.order.push("fill");
    throw new Error("no gap could be filled");
  }),
}));
vi.mock("./steps.js", () => ({
  layHere: vi.fn(async () => ({ captions: 2, live: [] })),
  layersOf: (laid: { captions: number }) => ({ captions: laid.captions, effects: [] }),
}));

const { CUTOUT_WAIT_MS, inTime, lateReason, withoutCutouts } = await import("./cutoutWait.js");

beforeEach(() => {
  vi.useFakeTimers();
  calls.order = [];
  calls.dropped = [];
});
afterEach(() => vi.useRealTimers());

const arriving = <T>(value: T, ms: number) =>
  new Promise<T>((done) => setTimeout(() => done(value), ms));

it("uses a cut-out that comes before the deadline, and gives up on one that comes after it", async () => {
  const by = Date.now() + CUTOUT_WAIT_MS;
  const quick = inTime(arriving("p2.webm", 30_000), by);
  const slow = inTime(arriving("p4.webm", 71_000), by);
  let slowGave: string | null | undefined;
  void slow.then((file) => (slowGave = file));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await quick).toBe("p2.webm");
  await vi.advanceTimersByTimeAsync(CUTOUT_WAIT_MS - 30_000);
  expect(slowGave).toBeNull();
  await vi.advanceTimersByTimeAsync(31_000);
  expect(slowGave).toBeNull();
});

it("counts the wait from the plan, not from when the effect was placed", async () => {
  const by = Date.now() + CUTOUT_WAIT_MS;
  await vi.advanceTimersByTimeAsync(CUTOUT_WAIT_MS - 5_000);
  const placedLate = inTime(arriving("p6.webm", 10_000), by);
  let gave: string | null | undefined;
  void placedLate.then((file) => (gave = file));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(gave).toBeNull();
});

it("passes on a cut-out that failed, and gives up at once when the deadline has passed", async () => {
  await expect(inTime(Promise.reject(new Error("refused")), Date.now() + 1000)).rejects.toThrow(
    "refused",
  );
  const past = inTime(new Promise<string>(() => undefined), Date.now() - 1);
  await vi.advanceTimersByTimeAsync(0);
  expect(await past).toBeNull();
});

it("takes the effects off before filling the seconds they leave, and keeps going when nothing fills them", async () => {
  const gone = [{ id: "p4", reason: lateReason }];
  const layers = await withoutCutouts({} as Work, gone);
  expect(calls.order).toEqual(["drop", "fill"]);
  expect(calls.dropped).toEqual(gone);
  expect(lateReason).toBe("its cut-out did not come within 60 s of the plan");
  expect(layers).toEqual({ captions: 2, effects: [] });
});
