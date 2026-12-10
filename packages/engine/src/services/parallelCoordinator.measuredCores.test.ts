import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getHeapStatistics } from "v8";
import { computeWorkerSizing } from "./parallelCoordinator.js";

const { box } = vi.hoisted(() => ({ box: { memoryMb: 64 * 1024, cpus: 6 } }));
// A container with a 6-CPU quota on a 32-core host.
vi.mock("./systemMemory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./systemMemory.js")>()),
  usableCpuCount: () => 32,
  getCgroupCpuLimit: () => box.cpus,
  cpuBudget: () => box.cpus,
  getSystemTotalMb: () => box.memoryMb,
}));
vi.mock("v8", async (importOriginal) => {
  const v8 = await importOriginal<typeof import("v8")>();
  return { ...v8, default: v8, getHeapStatistics: vi.fn(v8.getHeapStatistics) };
});

const heapMb = (mb: number) =>
  vi.mocked(getHeapStatistics).mockReturnValue({
    heap_size_limit: mb * 1024 ** 2,
  } as ReturnType<typeof getHeapStatistics>);
const size = (
  captureCostMultiplier: number,
  measuredCoresPerWorker?: number,
  frames = 1800,
  measuredBrowserRssMb = 300,
) =>
  computeWorkerSizing(frames, undefined, {
    concurrency: "auto",
    coresPerWorker: 2.5,
    captureCostMultiplier,
    measuredCoresPerWorker,
    measuredBrowserRssMb,
  });

describe("worker cap from the CPU one worker used", () => {
  beforeEach(() => {
    heapMb(16_384);
    Object.assign(box, { memoryMb: 64 * 1024, cpus: 6 });
  });
  afterEach(() => vi.mocked(getHeapStatistics).mockRestore());

  it("gives a one-thread page every CPU of the limit", () => {
    expect(size(8).workers).toBe(1);
    expect(size(8, 1.001).workers).toBe(6);
  });

  // Calibration reads such a page at up to the whole limit (6.002 of 6). Workers it does not need are not taken away.
  it("never goes under the cost cap, whatever one worker used", () => {
    expect(size(2.34).workers).toBe(5);
    expect(size(2.34, 6.002)).toMatchObject({ workers: 5, boundBy: "contention" });
    expect(size(1.83)).toMatchObject({ workers: 6, boundBy: "cpu" });
    expect(size(1.83, 6.002)).toMatchObject({ workers: 6, boundBy: "cpu" });
    expect(size(8, 6.002).workers).toBe(1);
  });

  it("rounds up", () => {
    expect(size(8, 2.9).workers).toBe(3);
  });

  it("counts a worker that used less than one core as one", () => {
    box.cpus = 1;
    expect(size(8, 0.2).workers).toBe(1);
  });

  it("does not raise a count memory lowered", () => {
    box.memoryMb = 8 * 1024;
    expect(size(1)).toMatchObject({ workers: 2, boundBy: "memory" });
    expect(size(8, 1.001)).toMatchObject({ workers: 2, boundBy: "memory" });
  });

  // 4 GB after its first drawn frames: 6 such browsers peaked at 23.9 GB, where 3 took 12.1.
  it("only raises to as many browsers as fit the memory one took once it had drawn", () => {
    box.memoryMb = 24 * 1024;
    expect(size(8, 1.001, 1800, 300).workers).toBe(6);
    expect(size(8, 1.001, 1800, 4_000).workers).toBe(3);
    expect(size(8, 1.001, 1800, 13_000).workers).toBe(1);
    expect(size(3.72, undefined).workers).toBe(3);
    expect(size(3.72, 1.001, 1800, 13_000).workers).toBe(3);
  });

  it("does not raise a count the heap lowered", () => {
    heapMb(2096);
    expect(size(1)).toMatchObject({ workers: 3, boundBy: "heap" });
    expect(size(8, 1.001)).toMatchObject({ workers: 3, boundBy: "heap" });
  });

  it("does not raise a count the frame count lowered", () => {
    expect(size(1, undefined, 100)).toMatchObject({ workers: 3, boundBy: "frames" });
    expect(size(8, 1.001, 100)).toMatchObject({ workers: 3, boundBy: "frames" });
  });

  it("leaves an explicit request alone", () => {
    expect(
      computeWorkerSizing(1800, 4, { captureCostMultiplier: 8, measuredCoresPerWorker: 1.001 })
        .workers,
    ).toBe(4);
  });

  it("uses measured browser RSS with headroom on >8 GB hosts instead of capping at static 1536 MB", () => {
    box.memoryMb = 16 * 1024;
    box.cpus = 6;
    const withoutRss = computeWorkerSizing(1800, undefined, {
      concurrency: "auto",
      captureCostMultiplier: 1,
    });
    expect(withoutRss).toMatchObject({ workers: 5, boundBy: "memory", memoryBasedWorkers: 5 });

    const withMeasuredRss = computeWorkerSizing(1800, undefined, {
      concurrency: "auto",
      captureCostMultiplier: 1,
      measuredBrowserRssMb: 250,
    });
    expect(withMeasuredRss.workers).toBe(6);
    expect(withMeasuredRss.memoryBasedWorkers).toBeGreaterThanOrEqual(6);

    const withHeavyRss = computeWorkerSizing(1800, undefined, {
      concurrency: "auto",
      captureCostMultiplier: 1,
      measuredBrowserRssMb: 700,
    });
    expect(withHeavyRss).toMatchObject({ workers: 5, boundBy: "memory" });
  });
});
