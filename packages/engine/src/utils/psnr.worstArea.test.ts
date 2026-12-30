import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { getFfmpegBinary } from "./ffmpegBinaries.js";
import { comparePictures, worstAreaOfPair } from "./psnr.js";

type Square = { x: number; y: number; size: number };

/** Two grey pictures side by side as a PPM stream; the second has one square of another level. */
async function* pair(width: number, height: number, square: Square, pieceBytes = 65_536) {
  const rgb = Buffer.alloc(width * height * 6, 100);
  for (let y = square.y; y < square.y + square.size; y++) {
    const from = (width * (2 * y + 1) + square.x) * 3;
    rgb.fill(200, from, from + square.size * 3);
  }
  const ppm = Buffer.concat([Buffer.from(`P6\n${width * 2} ${height}\n255\n`), rgb]);
  for (let i = 0; i < ppm.length; i += pieceBytes) yield ppm.subarray(i, i + pieceBytes);
}

it("scores one damaged small area by itself, not diluted by the rest of the picture", async () => {
  const damaged = await worstAreaOfPair(pair(1280, 720, { x: 80, y: 40, size: 40 }));
  expect(damaged).toBeCloseTo(10 * Math.log10(255 ** 2 / 100 ** 2), 5);
  expect(await worstAreaOfPair(pair(1280, 720, { x: 0, y: 0, size: 0 }))).toBe(Infinity);
});

it("gives the same score however the stream is cut", async () => {
  const square = { x: 7, y: 5, size: 3 };
  const whole = await worstAreaOfPair(pair(64, 40, square));
  for (const bytes of [1, 7, 383]) {
    expect(await worstAreaOfPair(pair(64, 40, square, bytes))).toBe(whole);
  }
});

it("covers the last pixels of a picture that is no whole number of areas", async () => {
  expect(await worstAreaOfPair(pair(1000, 730, { x: 999, y: 729, size: 1 }))).toBeLessThan(60);
});

it("refuses to score a stream that stops early", async () => {
  async function* cut() {
    yield Buffer.from("P6\n2 2\n255\nabcabc");
  }
  await expect(worstAreaOfPair(cut())).rejects.toThrow("1 of 2 rows");
});

const ffmpeg = getFfmpegBinary();
const hasFfmpeg = spawnSync(ffmpeg, ["-version"]).status === 0;

it.skipIf(!hasFfmpeg)(
  "finds in two real pictures what the whole-picture score passes",
  async () => {
    const jpeg = (filter: string) =>
      // prettier-ignore
      spawnSync(ffmpeg, [
      "-v", "error", "-f", "lavfi", "-i", `color=0x204060:s=1280x720,${filter}`,
      "-frames:v", "1", "-q:v", "2", "-f", "mjpeg", "-",
    ]).stdout;
    const good = jpeg("null");
    const bad = jpeg("drawbox=x=1200:y=640:w=40:h=40:color=red:t=fill");
    const same = await comparePictures(good, good);
    expect(same).toEqual({ db: Infinity, worstAreaDb: Infinity });
    const { db, worstAreaDb } = await comparePictures(good, bad);
    expect(db).toBeGreaterThan(32);
    expect(worstAreaDb).toBeLessThan(15);
  },
);
