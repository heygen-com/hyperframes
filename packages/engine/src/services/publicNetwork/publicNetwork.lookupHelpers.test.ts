import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

const mocks = vi.hoisted(() => ({ resolve4: vi.fn(), execFile: vi.fn() }));
vi.mock("node:child_process", () => ({ execFile: mocks.execFile }));
vi.mock("node:fs/promises", () => ({ readFile: async () => "" }));
vi.mock("node:dns", () => ({
  promises: {
    Resolver: class {
      resolve4 = mocks.resolve4;
      cancel() {}
    },
  },
}));
import { resolvePublicAddress } from "./publicNetwork.js";

type HelperEnds = (error: Error | null, stdout: string, stderr: string) => void;

/** Helpers started and not yet ended, oldest first; a test ends each one itself. */
const running: { host: string; ends: HelperEnds }[] = [];
const answer = (helper: { ends: HelperEnds }, addresses: string[]) =>
  helper.ends(null, JSON.stringify(addresses), "");
const fail = (helper: { ends: HelperEnds }) =>
  helper.ends(new Error("Command failed"), "", "ENOTFOUND");

const endByTimeout = (helper: { ends: HelperEnds }) =>
  helper.ends(Object.assign(new Error("Command failed"), { killed: true }), "", "");

const outcome = (host: string) => resolvePublicAddress(host).catch((error: Error) => error.message);

describe("system lookup helpers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    mocks.resolve4.mockRejectedValue(new Error("queryA ENOTFOUND"));
    mocks.execFile.mockImplementation((_file, args: string[], _options, ends: HelperEnds) => {
      running.push({ host: args[2] ?? "", ends });
      return Object.assign(new EventEmitter(), { kill: vi.fn() });
    });
  });

  afterEach(async () => {
    while (running.length > 0) {
      fail(running.shift()!);
      await vi.advanceTimersByTimeAsync(0);
    }
    vi.useRealTimers();
  });

  it("run eight at a time however many names are asked, and start the next as one ends", async () => {
    const asked = Array.from({ length: 200 }, (_, i) => outcome(`many-${i}.example.org`));
    await vi.advanceTimersByTimeAsync(0);
    expect(running).toHaveLength(8);

    answer(running.shift()!, ["8.8.8.8"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(await asked[0]).toBe("8.8.8.8");
    expect(running).toHaveLength(8);
    expect(mocks.execFile).toHaveBeenCalledTimes(9);
  });

  it("fail the names still waiting at their deadline without starting a helper for them", async () => {
    const asked = Array.from({ length: 20 }, (_, i) => outcome(`late-${i}.example.org`));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await asked[19]).toBe("DNS timed out");
    const startedBefore = mocks.execFile.mock.calls.length;

    while (running.length > 0) {
      fail(running.shift()!);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(mocks.execFile).toHaveBeenCalledTimes(startedBefore);
  });

  it("ask again at once for a name that ran out of time while waiting", async () => {
    const asked = Array.from({ length: 9 }, (_, i) => outcome(`waited-${i}.example.org`));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await asked[8]).toBe("DNS timed out");
    while (running.length > 0) {
      fail(running.shift()!);
      await vi.advanceTimersByTimeAsync(0);
    }
    mocks.execFile.mockClear();

    const again = outcome("waited-8.example.org");
    await vi.advanceTimersByTimeAsync(0);
    expect(running.map((helper) => helper.host)).toEqual(["waited-8.example.org"]);
    answer(running.shift()!, ["8.8.8.8"]);
    expect(await again).toBe("8.8.8.8");
  });

  it("ask again at once for a name whose helper started late and was stopped at the deadline", async () => {
    const asked = Array.from({ length: 9 }, (_, i) => outcome(`starved-${i}.example.org`));
    await vi.advanceTimersByTimeAsync(9_950);
    fail(running.shift()!);
    await vi.advanceTimersByTimeAsync(0);
    const late = running.find((helper) => helper.host === "starved-8.example.org")!;
    running.splice(running.indexOf(late), 1);
    endByTimeout(late);
    expect(await asked[8]).toBe("DNS timed out");
    while (running.length > 0) {
      fail(running.shift()!);
      await vi.advanceTimersByTimeAsync(0);
    }
    mocks.execFile.mockClear();

    const again = outcome("starved-8.example.org");
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.execFile).toHaveBeenCalledOnce();
    answer(running.shift()!, ["8.8.8.8"]);
    expect(await again).toBe("8.8.8.8");
  });

  it("give a caller that arrives after a waiting lookup ran out of time a lookup of its own", async () => {
    const first = Array.from({ length: 9 }, (_, i) => outcome(`queued-${i}.example.org`));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await first[8]).toBe("DNS timed out");
    await vi.advanceTimersByTimeAsync(500);

    const fresh = outcome("queued-8.example.org");
    await vi.advanceTimersByTimeAsync(500);
    fail(running.shift()!);
    await vi.advanceTimersByTimeAsync(0);
    expect(await Promise.race([fresh, "still waiting"])).toBe("still waiting");
    const own = running.find((helper) => helper.host === "queued-8.example.org")!;
    running.splice(running.indexOf(own), 1);
    answer(own, ["8.8.8.8"]);
    expect(await fresh).toBe("8.8.8.8");
  });

  it("keep a waiting lookup alive for a caller that joined it with time left", async () => {
    const first = Array.from({ length: 9 }, (_, i) => outcome(`joined-${i}.example.org`));
    await vi.advanceTimersByTimeAsync(9_900);
    const joiner = outcome("joined-8.example.org");
    await vi.advanceTimersByTimeAsync(300);
    expect(await first[8]).toBe("DNS timed out");

    fail(running.shift()!);
    await vi.advanceTimersByTimeAsync(0);
    const started = running.find((helper) => helper.host === "joined-8.example.org");
    expect(started).toBeDefined();
    running.splice(running.indexOf(started!), 1);
    answer(started!, ["8.8.8.8"]);
    expect(await joiner).toBe("8.8.8.8");
  });

  it("share one helper among callers asking for the same name together", async () => {
    const asked = Array.from({ length: 50 }, () => outcome("same.example.org"));
    await vi.advanceTimersByTimeAsync(0);
    expect(running.map((helper) => helper.host)).toEqual(["same.example.org"]);

    answer(running.shift()!, ["8.8.8.8"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(new Set(await Promise.all(asked))).toEqual(new Set(["8.8.8.8"]));
  });

  it("answer a name that just failed without a new helper, and ask again after half a minute", async () => {
    const first = outcome("gone.example.org");
    await vi.advanceTimersByTimeAsync(0);
    fail(running.shift()!);
    expect(await first).toBe("DNS failed: ENOTFOUND");

    expect(await outcome("gone.example.org")).toBe("DNS failed: ENOTFOUND");
    expect(mocks.execFile).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(30_000);
    const later = outcome("gone.example.org");
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.execFile).toHaveBeenCalledTimes(2);
    answer(running.shift()!, ["8.8.8.8"]);
    expect(await later).toBe("8.8.8.8");
  });

  it("use DNS again for a name that just failed, as soon as DNS answers", async () => {
    const first = outcome("back.example.org");
    await vi.advanceTimersByTimeAsync(0);
    fail(running.shift()!);
    expect(await first).toBe("DNS failed: ENOTFOUND");

    mocks.resolve4.mockResolvedValue(["1.1.1.1"]);
    expect(await outcome("back.example.org")).toBe("1.1.1.1");
  });

  it("keep a system answer for five minutes, then ask again", async () => {
    const first = outcome("kept.example.org");
    await vi.advanceTimersByTimeAsync(0);
    answer(running.shift()!, ["8.8.8.8"]);
    expect(await first).toBe("8.8.8.8");

    await vi.advanceTimersByTimeAsync(299_000);
    expect(await outcome("kept.example.org")).toBe("8.8.8.8");
    expect(mocks.execFile).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(2_000);
    const later = outcome("kept.example.org");
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.execFile).toHaveBeenCalledTimes(2);
    answer(running.shift()!, ["9.9.9.9"]);
    expect(await later).toBe("9.9.9.9");
  });

  it("keep at most a thousand answers, dropping the oldest", async () => {
    for (let i = 0; i < 1_001; i += 1) {
      const asked = outcome(`kept-${i}.example.org`);
      await vi.advanceTimersByTimeAsync(0);
      answer(running.shift()!, ["8.8.8.8"]);
      expect(await asked).toBe("8.8.8.8");
    }
    mocks.execFile.mockClear();

    expect(await outcome("kept-1000.example.org")).toBe("8.8.8.8");
    expect(mocks.execFile).not.toHaveBeenCalled();

    const oldest = outcome("kept-0.example.org");
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.execFile).toHaveBeenCalledOnce();
    answer(running.shift()!, ["8.8.8.8"]);
    expect(await oldest).toBe("8.8.8.8");
  });
});
