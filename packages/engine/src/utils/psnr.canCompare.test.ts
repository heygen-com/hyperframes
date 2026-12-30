import { spawnSync } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getFfmpegBinary } from "./ffmpegBinaries.js";

const hasFfmpeg = spawnSync(getFfmpegBinary(), ["-version"]).status === 0;

/** Runs the real ffmpeg, with `part` of the command renamed to something this build does not have. */
async function checkWithout(part?: string) {
  const real = await vi.importActual<typeof ChildProcess>("node:child_process");
  const spawn = vi.fn((binary: string, args: string[], options: ChildProcess.SpawnOptions) =>
    real.spawn(binary, part ? args.map((a) => a.replaceAll(part, `no_${part}`)) : args, options),
  );
  vi.doMock("node:child_process", () => ({ ...real, spawn }));
  const { canComparePictures } = await import("./psnr.js");
  const works = [await canComparePictures(), await canComparePictures()];
  expect(spawn).toHaveBeenCalledTimes(1);
  return works;
}

beforeEach(() => void vi.resetModules());
afterEach(() => void vi.doUnmock("node:child_process"));

it.skipIf(!hasFfmpeg)("passes with a full ffmpeg and runs it once per process", async () => {
  expect(await checkWithout()).toEqual([true, true]);
});

it.skipIf(!hasFfmpeg).each(["psnr", "split", "hstack", "format=rgb24", "ppm", "image2pipe"])(
  "fails when ffmpeg has no %s",
  async (part) => {
    expect(await checkWithout(part)).toEqual([false, false]);
  },
);

it("fails when there is no ffmpeg", async () => {
  vi.stubEnv("HYPERFRAMES_FFMPEG_PATH", "/nonexistent/ffmpeg");
  try {
    expect(await checkWithout()).toEqual([false, false]);
  } finally {
    vi.unstubAllEnvs();
  }
});
