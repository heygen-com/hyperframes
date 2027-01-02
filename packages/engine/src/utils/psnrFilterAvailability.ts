import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getFfmpegBinary } from "./ffmpegBinaries.js";
import { isSpawnLockExhausted, retrySpawnWhileLocked } from "./spawnLockRetry.js";

/**
 * Which filters and hardware decoders the resident ffmpeg lists. Memoized for the process: an
 * install does not change within one CLI run, and each probe costs a subprocess (~50-100ms).
 */
const cachedLists = new Map<string, Promise<string | null>>();

function listed(flag: "-filters" | "-hwaccels"): Promise<string | null> {
  let list = cachedLists.get(flag);
  if (!list) cachedLists.set(flag, (list = listFfmpeg(flag)));
  return list;
}

const listsWord = (stdout: string | null, name: string) =>
  stdout !== null && new RegExp(`(^|\\s)${name}(\\s|$)`, "m").test(stdout);

// `-filters` and `-hwaccels` list one name per line; a whole-word match ignores longer names
// and banner prose that mentions it.
export async function isFfmpegFilterAvailable(name: string): Promise<boolean> {
  return listsWord(await listed("-filters"), name);
}

export async function isFfmpegHwaccelAvailable(name: string): Promise<boolean> {
  return listsWord(await listed("-hwaccels"), name);
}

/** Test-only: drop the memoized probe result. */
export function resetPsnrFilterAvailabilityCache(): void {
  cachedLists.clear();
}

async function listFfmpeg(flag: "-filters" | "-hwaccels"): Promise<string | null> {
  // Match `psnr.ts`: promisify lazily so a partial `node:child_process` mock
  // (test that omits `execFile`) doesn't crash at module load — it fails at
  // call time instead, and the try/catch below reports no filters at all.
  const execFileP = promisify(execFile);
  try {
    const { stdout } = await retrySpawnWhileLocked(getFfmpegBinary(), () =>
      execFileP(getFfmpegBinary(), ["-hide_banner", flag], {
        maxBuffer: 4 * 1024 * 1024,
        timeout: 5_000,
        windowsHide: true,
      }),
    );
    return stdout;
  } catch (error) {
    if (isSpawnLockExhausted(error)) cachedLists.delete(flag);
    return null;
  }
}
