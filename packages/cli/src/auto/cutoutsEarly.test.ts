import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  sent: [] as string[],
  parts: [] as unknown[][],
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn((_c: string, _a: string[], opts: { cwd: string }, done: Function) => {
    calls.sent.push(opts.cwd);
    // HeyGen's matte, written where the job was asked to put it.
    writeFileSync(join(opts.cwd, "matte.webm"), "");
    setTimeout(() => done(null, JSON.stringify({ ms: { upload: 5, heygen: 9, download: 2 } }), ""));
    return {
      stdout: { once: () => undefined },
      stderr: { once: () => undefined },
      kill: () => true,
    };
  }),
}));
vi.mock("./clip.js", async (real) => ({
  ...(await real<typeof import("./clip.js")>()),
  storedCut: vi.fn(async (p: { start: number }, _clip: unknown, into: string) => {
    writeFileSync(into, "");
    return { file: into, start: p.start };
  }),
  cutPart: vi.fn(async (file: string, from: number, start: number, end: number, into: string) => {
    calls.parts.push([file.replace(/^.*hf-cutouts-early-[^/\\]+[/\\]/, ""), from, start, end]);
    writeFileSync(into, "");
  }),
}));

const { Cutouts } = await import("./cutouts.js");
const { afterPick, byStart } = await import("./cutoutWait.js");

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hf-cutouts-early-"));
  calls.sent = [];
  calls.parts = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const clip = { path: "clip.mp4", seconds: 45, width: 1080, height: 1920 } as never;
const effect = (id: string, start: number, end: number) => ({
  id,
  start,
  end,
  effect: { name: id },
});

it("sends the opening's cut-out once the pick answers, before the plan, and the rest in the order they play", async () => {
  const order: string[] = [];
  const pick = afterPick(
    async () => void order.push("pick"),
    () => void order.push("opening"),
  );
  await pick();
  order.push("plan");
  expect(order).toEqual(["pick", "opening", "plan"]);
  const failing = afterPick(
    async () => {
      throw new Error("no answer");
    },
    () => void order.push("opening anyway"),
  );
  await expect(failing()).rejects.toThrow("no answer");
  expect(order.at(-1)).toBe("opening anyway");
  expect(byStart([effect("p9", 30, 33), effect("p4", 0.4, 6.4)]).map((p) => p.id)).toEqual([
    "p4",
    "p9",
  ]);
});

it("cuts an opening effect out of the opening's cut-out, sending nothing more, and keeps a cut-out as made", async () => {
  const cutouts = new Cutouts(clip, dir, () => undefined);
  const opening = cutouts.opening();
  const first = await cutouts.of(effect("p4", 0.4, 6.4));
  expect(await opening).toBe(join(dir, "cutout-0-8.webm"));
  expect(first).toBe(join(dir, "cutout-0.4-6.4.webm"));
  expect(calls.sent).toHaveLength(1);
  expect(calls.parts).toEqual([["cutout-0-8.webm", 0, 0.4, 6.4]]);

  // The seconds sent start at the effect's own start: the matte is kept as it came, untrimmed.
  const later = await cutouts.of(effect("p9", 14, 18));
  expect(calls.sent).toHaveLength(2);
  expect(later).toBe(join(dir, "cutout-14-18.webm"));
  expect(existsSync(later)).toBe(true);
  expect(existsSync(join(dir, "cut-out-p9", "matte.webm"))).toBe(false);
  expect(calls.parts).toHaveLength(1);
  const job = JSON.parse(readFileSync(join(dir, "cut-out-p9", "job.json"), "utf8"));
  expect(Object.keys(job.ms)).toEqual(["cut", "upload", "heygen", "download", "trim"]);
  expect(job.ms.heygen).toBe(9);
});

// fails without the fix: a screen recording with no one in it still sent its opening to HeyGen for a cut-out.
it("asks the opening's cut-out only when a head shows in its seconds", async () => {
  const { openingIfSeen } = await import("./cutoutWait.js");
  const opening = vi.fn(async () => "opening.webm");
  const seen = (heads: number[][]) => Promise.resolve({ heads } as never);
  await openingIfSeen({ opening }, seen([]), clip);
  await openingIfSeen({ opening }, seen([[20, 0.5, 0.3, 0.2]]), clip);
  expect(opening).not.toHaveBeenCalled();
  await openingIfSeen({ opening }, seen([[2, 0.5, 0.3, 0.2]]), clip);
  expect(opening).toHaveBeenCalledTimes(1);
});
