import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { CAPTURE_OVERRIDE_DEFAULTS } from "../config.js";
import { getFfmpegBinary } from "./ffmpegBinaries.js";
import { retrySpawnWhileLocked } from "./spawnLockRetry.js";

/**
 * PSNR (average, dB) between two same-dimension encoded images via ffmpeg.
 * Infinity means bit-identical pixels. Single source of truth for every
 * drawElement self-verify comparison (streaming drain + parallel disk path).
 */
export async function psnrDb(a: Buffer, b: Buffer): Promise<number> {
  // promisify(execFile) lazily, not at module load: this module is in the
  // engine's parallel-capture import chain, and a top-level call to a builtin
  // crashes any downstream test that partially mocks node:child_process
  // without an execFile export (vitest surfaces it as a load-time error).
  const execFileP = promisify(execFile);
  const dir = await mkdtemp(join(tmpdir(), "hf-de-verify-"));
  try {
    const pa = join(dir, "a.jpg");
    const pb = join(dir, "b.jpg");
    await Promise.all([writeFile(pa, a), writeFile(pb, b)]);
    const binary = getFfmpegBinary();
    const { stderr } = await retrySpawnWhileLocked(binary, () =>
      execFileP(binary, ["-hide_banner", "-i", pa, "-i", pb, "-lavfi", "psnr", "-f", "null", "-"], {
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      }),
    );
    const m = /average:(inf|[\d.]+)/.exec(stderr);
    if (!m) throw new Error(`psnr parse failed: ${stderr.slice(-300)}`);
    return m[1] === "inf" ? Infinity : Number(m[1]);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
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
