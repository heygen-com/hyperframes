import type { Stats } from "node:fs";
import { dirname, join } from "node:path";
import { lstat, mkdir, open, rm, stat, type FileHandle } from "node:fs/promises";
import { pinProjectRecord } from "../helpers/safePath.js";
import { fileTimeOf, statOf } from "./trackedFiles.js";

const CLOCK_PATH = ".hyperframes/history-clock";
const PROBE_PATH = ".hyperframes/history-clock-probe";
const MARGIN_MS = 20;

/** The record file's own path in the project, none where a link stands in the way of it or of its folder. */
function recordPath(projectDir: string, relativePath: string): string | null {
  const own = join(projectDir, relativePath);
  return pinProjectRecord(projectDir, relativePath) === own ? own : null;
}

/** A new file at `path`; none where a link or a folder stands there, and a link is never followed. */
async function freshFile(path: string): Promise<FileHandle | null> {
  await mkdir(dirname(path), { recursive: true });
  const found = await lstat(path).catch(() => undefined);
  if (found && !found.isFile()) return null;
  await rm(path, { force: true });
  return open(path, "wx");
}

async function stampThenStat(clock: string, absPath: string): Promise<[Stats, Stats] | null> {
  try {
    const handle = await freshFile(clock);
    if (!handle) return null;
    try {
      await handle.writeFile(`${process.pid} ${performance.now()}`);
    } finally {
      await handle.close();
    }
    const drive = await stat(clock);
    return [drive, await stat(absPath)];
  } catch {
    return null;
  }
}

const PROBE_WAIT_MS = 40;
const AN_HOUR_MS = 3_600_000;

/** True where a same-size write through an open file moves its modification and change times at once, and putting the modification time back leaves the change time where it is. */
async function datesWritesPromptly(probe: string): Promise<boolean> {
  const handle = await freshFile(probe);
  if (!handle) return false;
  try {
    await handle.write("a", 0);
    const first = await stat(probe);
    await new Promise((wait) => setTimeout(wait, PROBE_WAIT_MS));
    await handle.write("b", 0);
    const second = await stat(probe);
    const past = new Date(first.mtimeMs - AN_HOUR_MS);
    await handle.utimes(past, past);
    const third = await stat(probe);
    return (
      second.mtimeMs > first.mtimeMs &&
      second.ctimeMs > first.ctimeMs &&
      third.ctimeMs >= second.ctimeMs
    );
  } finally {
    await handle.close();
    await rm(probe, { force: true });
  }
}

/** Proves a file was read whole, on drives whose own file times show every later write. */
export class DriveTimes {
  private promptly: Promise<boolean> | undefined;

  constructor(private readonly projectDir: string) {}

  private async datesPromptly(): Promise<boolean> {
    const probe = recordPath(this.projectDir, PROBE_PATH);
    if (!probe) return false;
    this.promptly ??= datesWritesPromptly(probe).catch(() => {
      this.promptly = undefined;
      return false;
    });
    return this.promptly;
  }

  /** The file's stat once the drive's own clock is MARGIN_MS past its last change, so any later write must move it; none where the drive does not date a write through an open file at once (macOS exFAT, FAT, some network mounts), which keep the 2 s rule. */
  async provenStat(absPath: string): Promise<string | undefined> {
    const clock = recordPath(this.projectDir, CLOCK_PATH);
    if (!clock || !(await this.datesPromptly())) return undefined;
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
}
