import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createRenderCancellationScope,
  renderCancellationAdvice,
  stoppedByCancelSignal,
} from "./renderCancellation.js";

const { setHostHandlesSigint } = vi.hoisted(() => ({ setHostHandlesSigint: vi.fn() }));
vi.mock("@hyperframes/engine", () => ({ setHostHandlesSigint }));

afterEach(() => {
  vi.useRealTimers();
});

describe("createRenderCancellationScope ancestor monitoring", () => {
  it.each([
    { label: "dead", identity: "windows:birth", alive: false },
    { label: "identity-less", identity: null, alive: true },
  ])("stops capture before retaining a $label parent PID", ({ identity, alive }) => {
    const lookupIdentity = vi.fn(() => identity);
    const isAlive = vi.fn(() => alive);
    const cancellation = createRenderCancellationScope({
      signalTarget: { on: vi.fn(), off: vi.fn() },
      pid: 100,
      parentPid: (pid) => (pid === 100 ? 50 : 1),
      identity: lookupIdentity,
      isAlive,
    });

    cancellation.checkAncestors();

    expect(cancellation.signal.aborted).toBe(false);
    expect(isAlive).toHaveBeenCalledTimes(1);
    expect(lookupIdentity).toHaveBeenCalledTimes(alive ? 1 : 0);
    cancellation.dispose();
  });

  it("ends a Windows render whose parent ended, though a process it started got the parent's number", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const platform = process.platform;
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    onTestFinished(() => {
      Object.defineProperty(process, "platform", { value: platform });
      kill.mockRestore();
    });
    Object.defineProperty(process, "platform", { value: "win32" });
    const { startingParentAlive } = await import("./startingParent.js");
    const { createRenderCancellationScope: open } = await import("./renderCancellation.js");
    const cancellation = open({ signalTarget: { on: vi.fn(), off: vi.fn() }, detached: false });
    const unread = vi.spyOn(process, "ppid", "get").mockReturnValue(-1);
    kill.mockImplementation((pid) => {
      if (pid === -1) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      return true;
    });
    vi.advanceTimersByTime(2_000);
    expect(cancellation.signal.aborted).toBe(false);
    unread.mockRestore();

    kill.mockImplementationOnce(() => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
    startingParentAlive();
    vi.advanceTimersByTime(2_000);
    expect(cancellation.signal.aborted).toBe(true);
    cancellation.dispose();
  });

  it("owns Ctrl+C for the engine's browsers while the scope is open", () => {
    const cancellation = createRenderCancellationScope({
      signalTarget: { on: vi.fn(), off: vi.fn() },
      pid: 100,
      parentPid: () => 1,
    });
    expect(setHostHandlesSigint).toHaveBeenLastCalledWith(true);
    cancellation.dispose();
    expect(setHostHandlesSigint).toHaveBeenLastCalledWith(false);
  });

  it("keeps termination handlers installed until cancellation cleanup finishes", () => {
    const handlers = new Map<string, () => void>();
    const signalTarget = {
      on: vi.fn((signal: string, handler: () => void) => handlers.set(signal, handler)),
      off: vi.fn((signal: string) => handlers.delete(signal)),
    };
    const cancellation = createRenderCancellationScope({
      signalTarget,
      pid: 100,
      parentPid: () => 1,
    });

    handlers.get("SIGTERM")?.();
    handlers.get("SIGTERM")?.();

    expect(cancellation.signal.aborted).toBe(true);
    expect(handlers.has("SIGTERM")).toBe(true);
    cancellation.dispose();
    expect(handlers.size).toBe(0);
  });

  describe("with the process the render belongs to named", () => {
    // render 100 <- app 50 <- terminal 40 <- login shell 30
    const parents = new Map([
      [100, 50],
      [50, 40],
      [40, 30],
      [30, 1],
    ]);
    const open = (ownerPid: number | undefined, gone: Set<number>) =>
      createRenderCancellationScope({
        signalTarget: { on: vi.fn(), off: vi.fn() },
        platform: "linux",
        detached: false,
        pid: 100,
        parentPid: (pid) => parents.get(pid) ?? null,
        identity: (pid) => `birth-${pid}`,
        isAlive: (pid) => !gone.has(pid),
        ownerPid,
      });

    it.each([
      { ends: "what started it", owner: 50, pid: 40, stops: false },
      { ends: "the named process", owner: 50, pid: 50, stops: true },
      { ends: "a process between the render and it", owner: 40, pid: 50, stops: true },
      { ends: "a launcher, with nothing named", owner: undefined, pid: 40, stops: true },
      { ends: "a launcher, with one named that is not above it", owner: 77, pid: 40, stops: true },
      { ends: "the named process, not seen above it", owner: 77, pid: 77, stops: true },
    ])("$ends exits: stops $stops", ({ owner, pid, stops }) => {
      const gone = new Set<number>();
      const cancellation = open(owner, gone);
      cancellation.checkAncestors();
      expect(cancellation.signal.aborted).toBe(false);
      gone.add(pid);
      cancellation.checkAncestors();
      expect(cancellation.signal.aborted).toBe(stops);
      cancellation.dispose();
    });

    it("watches the named process on Windows past a wrapper between them", () => {
      const gone = new Set<number>();
      const cancellation = createRenderCancellationScope({
        signalTarget: { on: vi.fn(), off: vi.fn() },
        platform: "win32",
        detached: false,
        pid: 100,
        ancestorSnapshot: () => [{ pid: 60, identity: "" }],
        isAlive: (pid) => !gone.has(pid),
        ownerPid: 50,
      });
      cancellation.checkAncestors();
      expect(cancellation.signal.aborted).toBe(false);
      gone.add(50);
      cancellation.checkAncestors();
      expect(cancellation.signal.aborted).toBe(true);
      cancellation.dispose();
    });

    it("does not take a named process first readable later for another one", () => {
      let identity: string | null = null;
      const cancellation = createRenderCancellationScope({
        signalTarget: { on: vi.fn(), off: vi.fn() },
        platform: "linux",
        detached: false,
        parentPid: () => 1,
        identity: () => identity,
        isAlive: () => true,
        ownerPid: 50,
      });
      identity = "birth";
      cancellation.checkAncestors();
      expect(cancellation.signal.aborted).toBe(false);
      cancellation.dispose();
    });

    it("keeps a detached render running when the named process exits", () => {
      const cancellation = createRenderCancellationScope({
        signalTarget: { on: vi.fn(), off: vi.fn() },
        detached: true,
        isAlive: () => false,
        ownerPid: 50,
      });
      cancellation.checkAncestors();
      expect(cancellation.signal.aborted).toBe(false);
      cancellation.dispose();
    });

    it("stops a render whose named process was gone before it started", () => {
      const cancellation = open(77, new Set([77]));
      cancellation.checkAncestors();
      expect(cancellation.signal.reason).toMatchObject({
        message: "render_cancelled_parent_exited",
      });
      cancellation.dispose();
    });

    it("reads the name from HYPERFRAMES_RENDER_OWNER_PID and ignores one that is no process id", () => {
      onTestFinished(() => void vi.unstubAllEnvs());
      for (const [named, stops] of [
        ["50", false],
        ["app", true],
        ["", true],
      ] as const) {
        vi.stubEnv("HYPERFRAMES_RENDER_OWNER_PID", named);
        const gone = new Set<number>();
        const cancellation = open(undefined, gone);
        gone.add(40);
        cancellation.checkAncestors();
        expect(cancellation.signal.aborted, `named "${named}"`).toBe(stops);
        cancellation.dispose();
      }
    });
  });

  it("does not treat repeated identity lookup failures as proof an ancestor exited", () => {
    vi.useFakeTimers();
    let identity: string | null = "ancestor-birth-token";
    const cancellation = createRenderCancellationScope({
      signalTarget: { on: vi.fn(), off: vi.fn() },
      pid: 100,
      parentPid: (pid) => (pid === 100 ? 50 : 1),
      identity: () => identity,
      isAlive: () => true,
      parentPollIntervalMs: 10,
    });

    identity = null;
    vi.advanceTimersByTime(100);

    expect(cancellation.signal.aborted).toBe(false);
    cancellation.dispose();
  });

  it("aborts through the win32-compatible seam when the kernel proves the ancestor is gone", () => {
    vi.useFakeTimers();
    let identity: string | null = "ancestor-birth-token";
    let alive = true;
    const cancellation = createRenderCancellationScope({
      signalTarget: { on: vi.fn(), off: vi.fn() },
      pid: 100,
      parentPid: (pid) => (pid === 100 ? 50 : 1),
      identity: () => (identity === null ? null : `windows:${identity}`),
      isAlive: () => alive,
      parentPollIntervalMs: 10,
    });

    identity = null;
    alive = false;
    vi.advanceTimersByTime(10);

    expect(cancellation.signal.aborted).toBe(true);
    expect(cancellation.signal.reason).toMatchObject({
      message: "render_cancelled_parent_exited",
    });
    cancellation.dispose();
  });

  it("aborts when a live PID has a different birth identity", () => {
    let identity = "ancestor-birth-token";
    const cancellation = createRenderCancellationScope({
      signalTarget: { on: vi.fn(), off: vi.fn() },
      platform: "linux",
      pid: 100,
      parentPid: (pid) => (pid === 100 ? 50 : 1),
      identity: () => identity,
      isAlive: () => true,
    });

    identity = "reused-pid-birth-token";
    cancellation.checkAncestors();

    expect(cancellation.signal.aborted).toBe(true);
    cancellation.dispose();
  });

  it("takes the off-Linux process snapshot once and never from a checkpoint", () => {
    vi.useFakeTimers();
    const ancestorSnapshot = vi.fn(() => [{ pid: 50, identity: "windows:ancestor-birth-token" }]);
    const isAlive = vi.fn(() => true);
    const cancellation = createRenderCancellationScope({
      signalTarget: { on: vi.fn(), off: vi.fn() },
      platform: "win32",
      pid: 100,
      ancestorSnapshot,
      isAlive,
    });

    expect(ancestorSnapshot).toHaveBeenCalledExactlyOnceWith(100);
    vi.advanceTimersByTime(1_999);
    vi.advanceTimersByTime(1);
    expect(isAlive).toHaveBeenCalledOnce();
    cancellation.checkAncestors();
    cancellation.checkAncestors();
    expect(ancestorSnapshot).toHaveBeenCalledOnce();
    expect(isAlive).toHaveBeenCalledTimes(3);
    cancellation.dispose();
  });

  it("leaves SIGHUP ignored and parent ownership untracked for detached renders", () => {
    const handlers = new Map<string, () => void>();
    const parentPid = vi.fn(() => 50);
    const previous = process.env.HYPERFRAMES_RENDER_DETACHED;
    process.env.HYPERFRAMES_RENDER_DETACHED = "1";
    try {
      const cancellation = createRenderCancellationScope({
        signalTarget: {
          on: vi.fn((signal: string, handler: () => void) => handlers.set(signal, handler)),
          off: vi.fn((signal: string) => handlers.delete(signal)),
        },
        parentPid,
      });

      expect([...handlers.keys()]).toEqual(["SIGINT", "SIGTERM"]);
      expect(parentPid).not.toHaveBeenCalled();
      cancellation.checkAncestors();
      expect(cancellation.signal.aborted).toBe(false);
      cancellation.dispose();
    } finally {
      if (previous === undefined) delete process.env.HYPERFRAMES_RENDER_DETACHED;
      else process.env.HYPERFRAMES_RENDER_DETACHED = previous;
    }
  });
});

describe("stoppedByCancelSignal", () => {
  it("is true for a child killed by any signal the scope cancels on, SIGHUP included", () => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      expect(stoppedByCancelSignal({ signal })).toBe(true);
    }
  });

  it("is false when Node stopped the child or it stopped another way", () => {
    expect(stoppedByCancelSignal({ code: "ETIMEDOUT", signal: "SIGTERM" })).toBe(false);
    expect(stoppedByCancelSignal({ code: "ENOBUFS", signal: "SIGTERM" })).toBe(false);
    expect(stoppedByCancelSignal({ killed: true, signal: "SIGTERM" })).toBe(false);
    expect(stoppedByCancelSignal({ error: new Error("ETIMEDOUT"), signal: "SIGTERM" })).toBe(false);
    expect(stoppedByCancelSignal({ signal: "SIGKILL" })).toBe(false);
    expect(stoppedByCancelSignal({ code: 1, signal: null })).toBe(false);
  });
});

describe("renderCancellationAdvice", () => {
  it("says a launcher exited and names the switch that lets a render outlive it", () => {
    const advice = renderCancellationAdvice("render_cancelled_parent_exited");
    expect(advice).toContain("exited, so the render stopped with it");
    expect(advice).toContain("start it with --background");
    expect(advice).toContain("HYPERFRAMES_RENDER_DETACHED=1");
  });

  it.each([
    "render_cancelled_by_sigint",
    "render_cancelled_by_sigterm",
    "render_cancelled_by_sighup",
  ])("adds nothing to %s, which the person sent themselves", (reason) => {
    expect(renderCancellationAdvice(reason)).toBeNull();
  });
});
