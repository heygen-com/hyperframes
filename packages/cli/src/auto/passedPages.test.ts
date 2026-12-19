import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Placed } from "./plan.js";
import { OffOrigin } from "./sameOrigin.js";
import type { Work } from "./work.js";

const calls = vi.hoisted(() => ({
  live: [] as Placed[],
  madeLive: [] as string[],
  dropped: [] as string[],
  filled: 0,
}));

vi.mock("./layoutFix.js", async (real) => ({
  ...(await real<typeof import("./layoutFix.js")>()),
  placedNow: vi.fn(async () => calls.live),
}));
vi.mock("./layout.js", async (real) => ({
  ...(await real<typeof import("./layout.js")>()),
  madeLive: vi.fn(async (p: Placed) => void calls.madeLive.push(p.id)),
}));
vi.mock("./look.js", async (real) => ({
  ...(await real<typeof import("./look.js")>()),
  dropFromHere: vi.fn(async (_work: Work, gone: { id: string }[]) => {
    calls.dropped.push(...gone.map((one) => one.id));
    calls.live = calls.live.filter((p) => !gone.some((one) => one.id === p.id));
  }),
}));
vi.mock("./gapFill.js", () => ({
  filledGaps: vi.fn(async () => void (calls.filled += 1)),
}));

const { originKept, passedNow } = await import("./passedPages.js");

const TEMPLATE = "<div><h1>Sample words</h1></div>";
const SAFE = "<div><h1>Their words</h1></div>";
const OFF = "<div><h1>Their words</h1><script>new Image().src = 'x';</script></div>";

let dir = "";
let work: Work;

const effect = (id: string): Placed =>
  ({
    id,
    effect: { id: "lower-third", template: TEMPLATE },
    start: 1,
    end: 3,
  }) as unknown as Placed;
const pageOf = (id: string) => {
  const file = join(dir, `edit-${id}.html`);
  return existsSync(file) ? readFileSync(file, "utf8") : TEMPLATE;
};
const edited = (id: string, page: string) => writeFileSync(join(dir, `edit-${id}.html`), page);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "passed-"));
  work = {
    dir,
    file: (name: string) => join(dir, name),
    has: (name: string) => existsSync(join(dir, name)),
    json: async (name: string) => JSON.parse(readFileSync(join(dir, name), "utf8")),
    write: async (name: string, value: unknown) =>
      writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value)),
  } as unknown as Work;
  Object.assign(calls, { live: [], madeLive: [], dropped: [], filled: 0 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A gate refused while any live effect's page asks off its origin; what it saw when it passed. */
const gateOver = () => {
  const seen: Record<string, string>[] = [];
  const gate = async () => {
    const pages = Object.fromEntries(calls.live.map((p) => [p.id, pageOf(p.id)]));
    if (Object.values(pages).includes(OFF))
      throw new OffOrigin("the page asked for http://127.0.0.2/x, so the edit is not kept");
    seen.push(pages);
    return "gated";
  };
  return { gate, seen };
};

it("an off-origin edit from the last round never reaches the page that goes to render", async () => {
  calls.live = [effect("p1"), effect("p2"), effect("p3")];
  edited("p1", SAFE);
  await passedNow(work, effect("p1"));
  edited("p1", OFF);
  edited("p3", OFF);
  const { gate, seen } = gateOver();

  await expect(originKept(work, gate)).resolves.toBe("gated");

  expect(pageOf("p1")).toBe(SAFE);
  expect(calls.madeLive).toEqual(["p1"]);
  expect(calls.dropped).toEqual(["p3"]);
  expect(seen).toEqual([{ p1: SAFE, p2: TEMPLATE }]);
});

it("takes every effect out when the refusal is not on a page a look missed, and gives up after that", async () => {
  calls.live = [effect("p1"), effect("p2")];
  let runs = 0;
  const gate = async () => {
    runs += 1;
    throw new OffOrigin("the page asked for http://127.0.0.2/x, so the edit is not kept");
  };

  await expect(originKept(work, gate)).rejects.toBeInstanceOf(OffOrigin);

  expect(runs).toBe(3);
  expect(calls.dropped).toEqual(["p1", "p2"]);
  expect(calls.live).toEqual([]);
});

it("puts back or takes out every page no look passed when the gate fails for another reason", async () => {
  calls.live = [effect("p1"), effect("p2"), effect("p3")];
  edited("p1", SAFE);
  await passedNow(work, effect("p1"));
  edited("p1", OFF);
  edited("p2", OFF);
  const gate = vi.fn(async () => {
    throw new Error("the page never became ready to check");
  });

  await expect(originKept(work, gate)).rejects.toThrow("never became ready");

  expect(gate).toHaveBeenCalledTimes(1);
  expect(pageOf("p1")).toBe(SAFE);
  expect(calls.madeLive).toEqual(["p1"]);
  expect(calls.dropped).toEqual(["p2"]);
  expect(calls.live.map((p) => p.id)).toEqual(["p1", "p3"]);
  expect(calls.filled).toBe(0);
});

it("keeps every page a look passed when the gate fails for another reason", async () => {
  calls.live = [effect("p1"), effect("p2")];
  edited("p1", SAFE);
  await passedNow(work, effect("p1"));
  const gate = vi.fn(async () => {
    throw new Error("Failed to launch the browser process");
  });

  await expect(originKept(work, gate)).rejects.toThrow("Failed to launch");

  expect(pageOf("p1")).toBe(SAFE);
  expect(calls.madeLive).toEqual([]);
  expect(calls.dropped).toEqual([]);
});

it("runs a gate that ends without a verdict once, keeping what a look passed", async () => {
  calls.live = [effect("p1"), effect("p2")];
  edited("p1", SAFE);
  await passedNow(work, effect("p1"));
  edited("p2", OFF);
  const gate = vi.fn(async () => {
    throw new Error("the page never became ready to check");
  });

  await expect(originKept(work, gate)).rejects.toThrow("never became ready");
  await expect(originKept(work, gate)).rejects.toThrow("never became ready");

  expect(gate).toHaveBeenCalledTimes(2);
  expect(calls.dropped).toEqual(["p2"]);
  expect(calls.live.map((p) => p.id)).toEqual(["p1"]);
  expect(pageOf("p1")).toBe(SAFE);
});

const valued = (id: string, title: string): Placed =>
  ({ ...effect(id), params: { title } }) as unknown as Placed;

it("takes out an effect whose given values no look passed when the gate fails", async () => {
  calls.live = [valued("p1", "Their words")];
  await passedNow(work, valued("p1", "Their words"));
  calls.live = [valued("p1", "<img src=x onerror=go()>")];
  const gate = vi.fn(async () => {
    throw new Error("the page never became ready to check");
  });

  await expect(originKept(work, gate)).rejects.toThrow("never became ready");

  expect(calls.dropped).toEqual(["p1"]);
});

it("records the values an effect has now, not the ones it was handed to the look with", async () => {
  calls.live = [valued("p1", "Later words")];
  await passedNow(work, valued("p1", "Earlier words"));
  const gate = vi.fn(async () => {
    throw new Error("the page never became ready to check");
  });

  await expect(originKept(work, gate)).rejects.toThrow("never became ready");

  expect(calls.dropped).toEqual([]);
});

it("puts back an edited page but still takes the effect out when its values were never passed", async () => {
  calls.live = [valued("p1", "Their words")];
  edited("p1", SAFE);
  await passedNow(work, valued("p1", "Their words"));
  edited("p1", OFF);
  calls.live = [valued("p1", "Other words")];
  const gate = vi.fn(async () => {
    throw new Error("the page never became ready to check");
  });

  await expect(originKept(work, gate)).rejects.toThrow("never became ready");

  expect(calls.dropped).toEqual(["p1"]);
});
