import { describe, expect, it } from "vitest";
import { LeaseHeldError, LeaseLostError, LeaseUnavailableError } from "./errors.js";
import { holdLease, leaseTimings, withLease } from "./lease.js";
import type { Clock, LeaseAnswer, LeasePort } from "./types.js";

function fakeClock() {
  let now = 0;
  let tick: (() => void) | null = null;
  let every = 0;
  const timers = new Set<{ at: number; run: () => void }>();
  const clock: Clock = {
    now: () => now,
    every(run, ms) {
      tick = run;
      every = ms;
      return () => void (tick = null);
    },
    after(run, ms) {
      const timer = { at: now + ms, run };
      timers.add(timer);
      return () => void timers.delete(timer);
    },
  };
  return {
    clock,
    advance(ms: number) {
      now += ms;
      for (const timer of [...timers]) {
        if (timer.at > now) continue;
        timers.delete(timer);
        timer.run();
      }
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
      return next
        ? next()
        : Promise.resolve({ kind: "acquired", leaseId: "L1", ttlS: 60, renewed: true });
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
    renewed: false,
  });
const again: () => Promise<LeaseAnswer> = async () => ({
  kind: "acquired",
  leaseId: "L1",
  ttlS: 60,
  renewed: true,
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
    const { port, log } = fakePort([ok(), again, again]);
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

  it("aborts on the tick of the first renewal that throws", async () => {
    const time = fakeClock();
    const failing = async (): Promise<LeaseAnswer> => {
      throw new Error("offline");
    };
    const { port } = fakePort([ok(), failing]);
    const lease = await holdLease(port, time.clock);
    time.advance(20_000);
    await flush();
    expect(lease.signal.aborted).toBe(true);
    expect(lease.signal.reason).toBeInstanceOf(LeaseLostError);
    await lease.release();
  });

  it("aborts when a renewal hangs past its own timeout", async () => {
    const time = fakeClock();
    const hang = (): Promise<LeaseAnswer> => new Promise(() => undefined);
    const { port, log } = fakePort([ok(), hang]);
    const lease = await holdLease(port, time.clock);
    time.advance(20_000);
    await flush();
    expect(lease.signal.aborted).toBe(false);
    time.advance(9_999);
    await flush();
    expect(lease.signal.aborted).toBe(false);
    time.advance(1);
    await flush();
    expect(lease.signal.aborted).toBe(true);
    const released = lease.release();
    await flush();
    time.advance(10_000);
    await released;
    expect(log).toEqual(["acquire", "acquire", "release:L1"]);
  });

  it("caps the renewal timeout at the renew interval", async () => {
    const time = fakeClock();
    const hang = (): Promise<LeaseAnswer> => new Promise(() => undefined);
    const { port } = fakePort([ok(15), hang]);
    const lease = await holdLease(port, time.clock);
    time.advance(5_000);
    await flush();
    expect(lease.signal.aborted).toBe(false);
    time.advance(5_000);
    await flush();
    expect(lease.signal.aborted).toBe(true);
    const released = lease.release();
    await flush();
    time.advance(5_000);
    await released;
  });

  it("keeps the give-up timer as a backstop", async () => {
    const time = fakeClock();
    const { port } = fakePort([ok()]);
    const lease = await holdLease(port, time.clock);
    time.advance(60_000);
    expect(lease.signal.aborted).toBe(true);
    await lease.release();
  });

  it("waits for an in-flight renewal and releases the latest lease id", async () => {
    const time = fakeClock();
    let land: (answer: LeaseAnswer) => void = () => undefined;
    const pending = (): Promise<LeaseAnswer> => new Promise((resolve) => void (land = resolve));
    const { port, log } = fakePort([ok(), pending]);
    const lease = await holdLease(port, time.clock);
    time.advance(20_000);
    const released = lease.release();
    await flush();
    expect(log).toEqual(["acquire", "acquire"]);
    land({ kind: "acquired", leaseId: "L2", ttlS: 60, renewed: false });
    await released;
    expect(log).toEqual(["acquire", "acquire", "release:L2"]);
  });

  it("releases the lease id of a renewal that lands after its timeout", async () => {
    const time = fakeClock();
    let land: (answer: LeaseAnswer) => void = () => undefined;
    const pending = (): Promise<LeaseAnswer> => new Promise((resolve) => void (land = resolve));
    const { port, log } = fakePort([ok(), pending]);
    const lease = await holdLease(port, time.clock);
    time.advance(20_000);
    await flush();
    time.advance(10_000);
    await flush();
    expect(lease.signal.aborted).toBe(true);
    const released = lease.release();
    await flush();
    expect(log).toEqual(["acquire", "acquire"]);
    land({ kind: "acquired", leaseId: "L2", ttlS: 60, renewed: false });
    await released;
    expect(log).toEqual(["acquire", "acquire", "release:L2"]);
  });

  it("keeps the lease on a same-id renewal", async () => {
    const time = fakeClock();
    const { port, log } = fakePort([ok(), again]);
    const lease = await holdLease(port, time.clock);
    time.advance(20_000);
    await flush();
    expect(lease.signal.aborted).toBe(false);
    await lease.release();
    expect(log).toEqual(["acquire", "acquire", "release:L1"]);
  });

  it("aborts when a renewal comes back as a fresh lease and releases the new id", async () => {
    const time = fakeClock();
    const fresh = async (): Promise<LeaseAnswer> => ({
      kind: "acquired",
      leaseId: "L2",
      ttlS: 60,
      renewed: false,
    });
    const { port, log } = fakePort([ok(), fresh]);
    const lease = await holdLease(port, time.clock);
    time.advance(20_000);
    await flush();
    expect(lease.signal.aborted).toBe(true);
    expect(lease.signal.reason).toBeInstanceOf(LeaseLostError);
    await lease.release();
    expect(log).toEqual(["acquire", "acquire", "release:L2"]);
  });

  it("aborts when a renewal names a different lease id", async () => {
    const time = fakeClock();
    const other = async (): Promise<LeaseAnswer> => ({
      kind: "acquired",
      leaseId: "L2",
      ttlS: 60,
      renewed: true,
    });
    const { port, log } = fakePort([ok(), other]);
    const lease = await holdLease(port, time.clock);
    time.advance(20_000);
    await flush();
    expect(lease.signal.aborted).toBe(true);
    expect(lease.signal.reason).toBeInstanceOf(LeaseLostError);
    await lease.release();
    expect(log).toEqual(["acquire", "acquire", "release:L2"]);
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
