import { expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ args: [] as string[][] }));

// 10 frames of a 90x90 alpha matte, a head from row 9 over columns 36-53.
vi.mock("./clip.js", async (real) => ({
  ...(await real<typeof import("./clip.js")>()),
  exec: vi.fn(async (_bin: string, args: string[]) => {
    calls.args.push(args);
    const frame = new Uint8Array(90 * 90);
    for (let y = 9; y < 90; y++) for (let x = 36; x < 54; x++) frame[y * 90 + x] = 255;
    return { stdout: Buffer.concat(Array.from({ length: 10 }, () => frame)), stderr: "" };
  }),
}));

const { matteFilled } = await import("./matteTrack.js");

it("sets a value that follows the matte's crown from the cut-out, every 0.1 s", async () => {
  const meta = { follows: { crown: { of: "matte", as: "crown" } } };
  const [params, notes] = await matteFilled(meta, { size: 1 }, "/w/cutout.webm", true, 1, 1);
  expect(calls.args[0]).toContain("/w/cutout.webm");
  expect(params.size).toBe(1);
  expect(params.crown).toEqual(Array.from({ length: 10 }, (_, k) => [k / 10, 0.5, 0.1, 0.1]));
  expect(notes[0]).toContain("crown follows the top of the person's head");
});
