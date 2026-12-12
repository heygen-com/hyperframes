import { expect, it } from "vitest";
import { computeWorkerSizing, readWorkerMachine, type WorkerMachine } from "./workerSizing.js";

/** A machine with `cpuCount` cores and memory and heap that bound nothing. */
const machine = (cpuCount: number): WorkerMachine => ({
  cpuCount,
  totalMemoryMb: 1_000_000,
  heapLimitMb: 1_000_000,
  cpuQuota: null,
});
const LONG = 10_000;

// fails without the fix: the sizing read this process's machine whatever it was asked, so an app could not size a
// render for the machine that would run it.
it("sizes the machine given: a long render on 14 cores is 8 workers with Apple GPU disk capture, 5 without", () => {
  expect(
    computeWorkerSizing(LONG, undefined, { appleGpuDiskCapture: true }, machine(14)).workers,
  ).toBe(8);
  expect(computeWorkerSizing(LONG, undefined, {}, machine(14)).workers).toBe(5);
  expect(computeWorkerSizing(LONG, undefined, {}, machine(128)).workers).toBe(16);
  expect(computeWorkerSizing(LONG, undefined, { concurrency: 20 }, machine(64)).workers).toBe(20);
  expect(computeWorkerSizing(LONG, undefined, {}, { ...machine(64), cpuQuota: 3.5 }).workers).toBe(
    3,
  );
});

it("with no machine given, sizes this process's own", () => {
  expect(computeWorkerSizing(LONG)).toEqual(
    computeWorkerSizing(LONG, undefined, undefined, readWorkerMachine()),
  );
});
