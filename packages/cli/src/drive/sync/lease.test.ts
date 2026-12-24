import { describe, expect, it } from "vitest";
import { LeaseHeldError, LeaseLostError, LeaseUnavailableError } from "./errors.js";
import { holdLease, leaseTimings, withLease } from "./lease.js";
import type { Clock, LeaseAnswer, LeasePort } from "./types.js";

function fakeClock() {
  let now = 0;
  let tick: (() => void) | null = null;
  let every = 0;
  const clock: Clock = {
    now: () => now,
    every(run, ms) {
      tick = run;
      every = ms;
      return () => void (tick = null);
    },
  };
  return {
    clock,
    advance(ms: number) {
      now += ms;
      tick?.();
    },
    get every() {
      return every;
    },
    get running() {
      return tick !== null;
    },
  };
}

function fakePort(answers: (() => Promise<LeaseAnswer>)[]) {
  const log: string[] = [];
  const port: LeasePort = {
    acquire: () => {
      log.push("acquire");
      const next = answers.shift();
      return next ? next() : Promise.resolve({ kind: "acquired", leaseId: "L", ttlS: 60 });
    },
    release: async (id) => void log.push(`release:${id}`),
  };
  return { port, log };
}

const ok =
  (ttlS = 60): (() => Promise<LeaseAnswer>) =>
  async () => ({
    kind: "acquired",
    leaseId: "L1",
    ttlS,
  });
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("leaseTimings", () => {
  it("renews at a third of the ttl and gives up at three quarters", () => {
    expect(leaseTimings(60)).toEqual({ renewMs: 20_000, giveUpMs: 45_000 });
    expect(leaseTimings(30)).toEqual({ renewMs: 10_000, giveUpMs: 22_500 });
  });
  it("falls back to 60 s without a usable ttl", () => {
    expect(leaseTimings(undefined)).toEqual({ renewMs: 20_000, giveUpMs: 45_000 });
    expect(leaseTimings(0)).toEqual({ renewMs: 20_000, giveUpMs: 45_000 });
  });
});

describe("holdLease", () => {
  it("renews on the ttl cadence and releases at the end", async () => {
    const time = fakeClock();
    const { port, log } = fakePort([ok(), ok(), ok()]);
    await withLease(port, time.clock, undefined, async (signal) => {
      expect(time.every).toBe(20_000);
      time.advance(20_000);
      await flush();
      time.advance(20_000);
      await flush();
      expect(signal.aborted).toBe(false);
    });
    expect(log).toEqual(["acquire", "acquire", "acquire", "release:L1"]);
    expect(time.running).toBe(false);
  });

  it("uses the ttl the server answered with", async () => {
    const time = fakeClock();
    const { port } = fakePort([ok(30)]);
    const lease = await holdLease(port, time.clock);
    expect(time.every).toBe(10_000);
    await lease.release();
  });

  it("aborts when a renewal finds the lease taken", async () => {
    const time = fakeClock();
    const { port } = fakePort([ok(), async () => ({ kind: "held", holder: null })]);
    const lease = await holdLease(port, time.clock);
    time.advance(20_000);
    await flush();
    expect(lease.signal.aborted).toBe(true);
    expect(lease.signal.reason).toBeInstanceOf(LeaseLostError);
    await lease.release();
  });

  it("aborts after 45 s without a successful renewal", async () => {
    const time = fakeClock();
    const failing = async (): Promise<LeaseAnswer> => {
      throw new Error("offline");
    };
    const { port } = fakePort([ok(), failing, failing]);
    const lease = await holdLease(port, time.clock);
    time.advance(20_000);
    await flush();
    expect(lease.signal.aborted).toBe(false);
    time.advance(20_000);
    await flush();
    expect(lease.signal.aborted).toBe(false);
    time.advance(5_000);
    expect(lease.signal.aborted).toBe(true);
    await lease.release();
  });

  it("aborts on silence even while a renewal is still pending", async () => {
    const time = fakeClock();
    const hang = (): Promise<LeaseAnswer> => new Promise(() => undefined);
    const { port } = fakePort([ok(), hang]);
    const lease = await holdLease(port, time.clock);
    time.advance(20_000);
    time.advance(20_000);
    time.advance(5_000);
    expect(lease.signal.aborted).toBe(true);
    await lease.release();
  });

  it("follows an outer signal", async () => {
    const time = fakeClock();
    const { port } = fakePort([ok()]);
    const outer = new AbortController();
    const lease = await holdLease(port, time.clock, outer.signal);
    outer.abort();
    expect(lease.signal.aborted).toBe(true);
    await lease.release();
  });

  it("releases when the work throws", async () => {
    const time = fakeClock();
    const { port, log } = fakePort([ok()]);
    await expect(
      withLease(port, time.clock, undefined, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(log).toContain("release:L1");
  });

  it("never runs the work when the project is busy", async () => {
    const time = fakeClock();
    const holder = { name: "Sam", client_type: "desktop" };
    const { port, log } = fakePort([async () => ({ kind: "held", holder })]);
    let ran = false;
    await expect(
      withLease(port, time.clock, undefined, async () => void (ran = true)),
    ).rejects.toBeInstanceOf(LeaseHeldError);
    expect(ran).toBe(false);
    expect(log).toEqual(["acquire"]);
  });

  it("reports an unreachable server as unavailable", async () => {
    const time = fakeClock();
    const { port } = fakePort([
      async () => {
        throw new Error("timeout");
      },
    ]);
    await expect(holdLease(port, time.clock)).rejects.toBeInstanceOf(LeaseUnavailableError);
  });
});
