import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPTURE_OVERRIDE_DEFAULTS } from "../config.js";
import { getFfmpegBinary } from "./ffmpegBinaries.js";
import { isSpawnLockExhausted, retrySpawnWhileLocked } from "./spawnLockRetry.js";

/** How far two pictures are apart: over the whole picture, and in the one small area that differs most. */
export interface PictureDifference {
  db: number;
  worstAreaDb: number;
}

/** The areas are squares this fraction of the shorter side (40 px at 720p). */
const AREAS_ACROSS_SHORT_SIDE = 18;

/** Below this in any one area a frame is damaged, however good the rest of it is. */
export const DE_VERIFY_MIN_AREA_DB = 15;

/** Scores two pictures of one size that arrive row by row, each row of the first followed by the second's. */
class AreaScore {
  private readonly side: number;
  private readonly columns: number;
  private readonly rows: number;
  private readonly sums: Float64Array;
  private readonly values: Float64Array;
  private readonly rowPair: Uint8Array;
  private filled = 0;
  private y = 0;

  constructor(
    private readonly width: number,
    private readonly height: number,
  ) {
    this.side = Math.max(1, Math.floor(Math.min(width, height) / AREAS_ACROSS_SHORT_SIDE));
    // A strip narrower than one area joins its neighbour, so no score rests on a few edge pixels.
    this.columns = Math.floor(width / this.side);
    this.rows = Math.floor(height / this.side);
    this.sums = new Float64Array(this.columns * this.rows);
    this.values = new Float64Array(this.columns * this.rows);
    this.rowPair = new Uint8Array(width * 6);
  }

  add(rgb: Uint8Array): void {
    for (let from = 0; from < rgb.length; ) {
      const part = rgb.subarray(from, from + this.rowPair.length - this.filled);
      this.rowPair.set(part, this.filled);
      this.filled += part.length;
      from += part.length;
      if (this.filled === this.rowPair.length) this.addRow();
    }
  }

  private addRow(): void {
    const { rowPair, side, columns, width } = this;
    const first = Math.min(this.rows - 1, Math.floor(this.y / side)) * columns;
    for (let column = 0; column < columns; column++) {
      const end = (column === columns - 1 ? width : (column + 1) * side) * 3;
      let sum = 0;
      for (let i = column * side * 3; i < end; i++) {
        const d = (rowPair[i] ?? 0) - (rowPair[i + width * 3] ?? 0);
        sum += d * d;
      }
      this.sums[first + column] = (this.sums[first + column] ?? 0) + sum;
      this.values[first + column] = (this.values[first + column] ?? 0) + end - column * side * 3;
    }
    this.filled = 0;
    this.y++;
  }

  /** Lowest PSNR of any area; Infinity when the pictures are equal. */
  worstDb(): number {
    if (this.y !== this.height)
      throw new Error(`psnr parse failed: ${this.y} of ${this.height} rows`);
    const worst = this.sums.reduce((max, sum, i) => Math.max(max, sum / (this.values[i] ?? 1)), 0);
    return worst === 0 ? Infinity : 10 * Math.log10((255 * 255) / worst);
  }
}

/** The worst area of a PPM stream that holds two pictures side by side. */
export async function worstAreaOfPair(ppm: AsyncIterable<Buffer>): Promise<number> {
  let head = Buffer.alloc(0);
  let score: AreaScore | undefined;
  for await (const chunk of ppm) {
    if (score) {
      score.add(chunk);
      continue;
    }
    head = Buffer.concat([head, chunk]);
    const size = /^P6\s(\d+)\s(\d+)\s255\s/.exec(head.subarray(0, 40).toString("latin1"));
    if (!size) continue;
    score = new AreaScore(Number(size[1]) / 2, Number(size[2]));
    score.add(head.subarray(size[0].length));
  }
  if (!score) throw new Error("psnr parse failed: no picture pair");
  return score.worstDb();
}

async function runComparison(binary: string, args: string[], timeout?: number) {
  const child = spawn(binary, args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout,
  });
  let stderr = "";
  child.stderr.on("data", (text) => (stderr = (stderr + text).slice(-65536)));
  const closed = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  const [area, exit] = await Promise.allSettled([worstAreaOfPair(child.stdout), closed]);
  if (exit.status === "rejected") throw exit.reason;
  if (exit.value !== 0) throw new Error(`psnr failed (exit ${exit.value}): ${stderr.slice(-300)}`);
  if (area.status === "rejected") throw area.reason;
  return { stderr, worstAreaDb: area.value };
}

/**
 * Compares two same-dimension encoded images via ffmpeg. Infinity means bit-identical pixels.
 * Single source of truth for every drawElement self-verify comparison (streaming drain + parallel
 * disk path).
 */
export async function comparePictures(
  a: Buffer,
  b: Buffer,
  timeoutMs?: number,
): Promise<PictureDifference> {
  const dir = await mkdtemp(join(tmpdir(), "hf-de-verify-"));
  try {
    const pa = join(dir, "a.jpg");
    const pb = join(dir, "b.jpg");
    await Promise.all([writeFile(pa, a), writeFile(pb, b)]);
    const binary = getFfmpegBinary();
    const graph = "[0]split[a][c];[1]split[b][d];[a][b]psnr[score];[c][d]hstack,format=rgb24[both]";
    // prettier-ignore
    const args = [
      "-hide_banner", "-i", pa, "-i", pb, "-lavfi", graph,
      "-map", "[score]", "-f", "null", "-",
      "-map", "[both]", "-frames:v", "1", "-c:v", "ppm", "-f", "image2pipe", "-",
    ];
    const { stderr, worstAreaDb } = await retrySpawnWhileLocked(binary, () =>
      runComparison(binary, args, timeoutMs),
    );
    const m = /average:(inf|[\d.]+)/.exec(stderr);
    if (!m) throw new Error(`psnr parse failed: ${stderr.slice(-300)}`);
    return { db: m[1] === "inf" ? Infinity : Number(m[1]), worstAreaDb };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** A grey 16x16 JPEG. */
const TINY_JPEG =
  "/9j/4AAQSkZJRgABAgAAAQABAAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABKAAEAAAAAAAAAAAAAAAAAAAAAAQEAAAAAAAAAAAAAAAAAAAAAEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAEAAQAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AAA//2Q==";
let comparisonWorks: Promise<boolean> | undefined;

/**
 * Whether this host's ffmpeg can run {@link comparePictures}: runs it once per process on a tiny
 * picture, so every filter, encoder and output it uses is covered. False on any failure; never rejects.
 */
export function canComparePictures(): Promise<boolean> {
  const picture = Buffer.from(TINY_JPEG, "base64");
  return (comparisonWorks ??= comparePictures(picture, picture, 5_000).then(
    () => true,
    (error) => {
      if (isSpawnLockExhausted(error)) comparisonWorks = undefined;
      return false;
    },
  ));
}

/** The whole-picture PSNR (average, dB) alone. */
export async function psnrDb(a: Buffer, b: Buffer): Promise<number> {
  return (await comparePictures(a, b)).db;
}

/**
 * The drawElement self-verify PSNR floor (dB) for a resolved config's floor. A floor within [10, 60] applies;
 * out of range or unset is 32, which separates real compositor damage from encoder noise.
 */
export function resolveDeVerifyMinDb(requested?: number): number {
  const raw = requested ?? CAPTURE_OVERRIDE_DEFAULTS.verifyMinDb;
  return Number.isFinite(raw) && raw >= 10 && raw <= 60
    ? raw
    : CAPTURE_OVERRIDE_DEFAULTS.verifyMinDb;
}
