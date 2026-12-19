import type { Stats } from "node:fs";
import { dirname } from "node:path";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { pinProjectRecord } from "../helpers/safePath.js";
import { fileTimeOf, statOf } from "./trackedFiles.js";

const CLOCK_PATH = ".hyperframes/history-clock";
const MARGIN_MS = 20;

async function stampThenStat(clock: string, absPath: string): Promise<[Stats, Stats] | null> {
  try {
    await mkdir(dirname(clock), { recursive: true });
    await writeFile(clock, `${process.pid} ${performance.now()}`);
    const drive = await stat(clock);
    return [drive, await stat(absPath)];
  } catch {
    return null;
  }
}

/** The file's stat once the drive's own clock is MARGIN_MS past its last change, so any later write must move it. Drives that date to the second or coarser (FAT, exFAT, some network mounts) never show that margin and keep the 2 s rule. */
export async function provenStat(projectDir: string, absPath: string): Promise<string | undefined> {
  const clock = pinProjectRecord(projectDir, CLOCK_PATH);
  if (!clock) return undefined;
  let short = 0;
  for (let look = 0; look < 2; look += 1) {
    if (look)
      await new Promise((wait) => setTimeout(wait, Math.min(short, MARGIN_MS) + MARGIN_MS / 2));
    const stamped = await stampThenStat(clock, absPath);
    if (!stamped || stamped[0].dev !== stamped[1].dev) return undefined;
    const [drive, file] = stamped;
    short = MARGIN_MS - (fileTimeOf(drive) - fileTimeOf(file));
    if (short <= 0) return statOf(file);
  }
  return undefined;
}
