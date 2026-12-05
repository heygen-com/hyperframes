import { open, readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { missingAsUndefined } from "./safePath.js";

const POLL_MS = 500;
const UNREADABLE_LOCK_MS = 10_000;

function lockPathFor(cachePath: string): string {
  return join(dirname(cachePath), `.lock-${basename(cachePath)}`);
}

export async function copyLockOwners(cacheDir: string): Promise<Set<number>> {
  const owners = new Set<number>();
  for (const marker of await readdir(cacheDir, { withFileTypes: true })) {
    if (!marker.isFile() || !marker.name.startsWith(".lock-")) continue;
    const pid = Number(
      await readFile(join(cacheDir, marker.name), "utf8").catch(missingAsUndefined),
    );
    if (pid) owners.add(pid);
  }
  return owners;
}

export class CopyLockStalledError extends Error {
  constructor(copy: string, stallMs: number) {
    super(
      `another process holds the copy of ${copy} and has made no progress for ${Math.round(stallMs / 1000)}s`,
    );
    this.name = "CopyLockStalledError";
  }
}

type Sightings = Map<string, { mtimeMs: number; seenAt: number }>;

function changedNoLaterThanFirstSeen(sightings: Sightings, file: string, mtimeMs: number): number {
  const earlier = sightings.get(file);
  const seenAt = earlier?.mtimeMs === mtimeMs ? earlier.seenAt : Date.now();
  sightings.set(file, { mtimeMs, seenAt });
  return Math.min(mtimeMs, seenAt);
}

async function lastActivityMs(
  cachePath: string,
  lockPath: string,
  unguessablePieceName: string | undefined,
  sightings: Sightings,
): Promise<number> {
  const name = basename(cachePath);
  const isPiece = (file: string) =>
    unguessablePieceName !== undefined &&
    (file.startsWith(unguessablePieceName) ||
      (file.startsWith(".tmp-") && file.includes(`-${unguessablePieceName}`)));
  const mine = (file: string) =>
    file === basename(lockPath) ||
    (file.startsWith(".tmp-") && file.endsWith(`-${name}`)) ||
    isPiece(file);
  let newest = 0;
  for (const file of await readdir(dirname(cachePath))) {
    if (!mine(file)) continue;
    const changed = (await stat(join(dirname(cachePath), file)).catch(() => undefined))?.mtimeMs;
    newest = Math.max(newest, changedNoLaterThanFirstSeen(sightings, file, changed ?? 0));
  }
  return newest;
}

async function ownerIsAlive(lockPath: string): Promise<boolean> {
  try {
    const pid = Number(await readFile(lockPath, "utf8"));
    if (!Number.isInteger(pid) || pid <= 0) {
      return Date.now() - (await stat(lockPath)).mtimeMs < UNREADABLE_LOCK_MS;
    }
    return processIsAlive(pid);
  } catch {
    return false;
  }
}

export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** The right to make the copy at `cachePath`; null once `copyMade` holds; throws on a stalled live owner. */
export async function acquireCopyLock(
  cachePath: string,
  copyMade: (path: string) => boolean,
  signal: AbortSignal,
  stallMs: number,
  unguessablePieceName?: string,
): Promise<(() => Promise<void>) | null> {
  const lockPath = lockPathFor(cachePath);
  const sightings: Sightings = new Map();
  for (;;) {
    signal.throwIfAborted();
    if (copyMade(cachePath)) return null;
    try {
      const lock = await open(lockPath, "wx");
      try {
        await lock.writeFile(String(process.pid));
      } finally {
        await lock.close();
      }
      if (!copyMade(cachePath)) return () => rm(lockPath, { force: true });
      await rm(lockPath, { force: true });
      return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    if (!(await ownerIsAlive(lockPath))) await rm(lockPath, { force: true });
    else if (
      Date.now() - (await lastActivityMs(cachePath, lockPath, unguessablePieceName, sightings)) >
      stallMs
    )
      throw new CopyLockStalledError(basename(cachePath), stallMs);
    else await pause(POLL_MS, signal);
  }
}
