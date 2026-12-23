import type { Stats } from "node:fs";
import { dirname, join } from "node:path";
import { mkdir, open, rm, stat, type FileHandle } from "node:fs/promises";
import { pinProjectRecord } from "../helpers/safePath.js";
import { RACY_MS, statOf } from "./trackedFiles.js";

const CLOCK_PATH = ".hyperframes/history-clock";
const PROBE_PATH = ".hyperframes/history-clock-probe";
const MARGIN_MS = 20;

/** The record file's own path in the project, none where a link stands in the way of it or of its folder. */
function recordPath(projectDir: string, relativePath: string): string | null {
  const own = join(projectDir, relativePath);
  return pinProjectRecord(projectDir, relativePath) === own ? own : null;
}

/** A new file at `path`: what stands there, a link included, is removed and never followed, and a folder there fails the call. */
async function freshFile(path: string): Promise<FileHandle> {
  await mkdir(dirname(path), { recursive: true });
  await rm(path, { force: true });
  return open(path, "wx");
}

async function stampThenStat(clock: string, absPath: string): Promise<[Stats, Stats] | null> {
  try {
    const handle = await freshFile(clock);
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

export interface ProvenStat {
  stat: string;
  /** RACY_MS past the file's last change: what the 2 s rule waits for, so one read is enough. */
  settled: boolean;
}

export class DriveTimes {
  private promptly: Promise<boolean> | undefined;
  private stamping: Promise<unknown> = Promise.resolve();

  constructor(private readonly projectDir: string) {}

  async datesPromptly(): Promise<boolean> {
    const probe = recordPath(this.projectDir, PROBE_PATH);
    if (!probe) return false;
    this.promptly ??= datesWritesPromptly(probe).catch(() => {
      this.promptly = undefined;
      return false;
    });
    return this.promptly;
  }

  /** The file's stat once the drive's own clock is MARGIN_MS past its last change, so any later write must move it; none where datesWritesPromptly fails (FAT on its write and put-back checks, macOS exFAT on the put-back check), which keep the 2 s rule; network mounts are untested. */
  async provenStat(absPath: string): Promise<ProvenStat | undefined> {
    const clock = recordPath(this.projectDir, CLOCK_PATH);
    if (!clock || !(await this.datesPromptly())) return undefined;
    let short = 0;
    for (let look = 0; look < 2; look += 1) {
      if (look)
        await new Promise((wait) => setTimeout(wait, Math.min(short, MARGIN_MS) + MARGIN_MS / 2));
      // One clock file: two stamps at once would each find the other's in the way.
      const stamp = this.stamping.then(() => stampThenStat(clock, absPath));
      this.stamping = stamp;
      const stamped = await stamp;
      if (!stamped || stamped[0].dev !== stamped[1].dev) return undefined;
      const [drive, file] = stamped;
      // The change time alone: a modification time can be anything, a camera's wrong clock included.
      const age = drive.ctimeMs - file.ctimeMs;
      short = MARGIN_MS - age;
      if (short <= 0) return { stat: statOf(file), settled: age >= RACY_MS };
    }
    return undefined;
  }
}
