import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { uptime } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { cannotHardLink, replaceFileAtomicallyAsync } from "@hyperframes/core/atomic-file";

export class HistoryBusyError extends Error {
  constructor(
    readonly pid: number,
    readonly url?: string,
  ) {
    super(`This project's history is open in another process (pid ${pid}).`);
    this.name = "HistoryBusyError";
  }
}

function busyOnWindows(error: unknown): boolean {
  return (
    process.platform === "win32" &&
    ["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
  );
}

function mayOnlyRead(error: unknown): boolean {
  return (
    !busyOnWindows(error) &&
    ["EPERM", "EACCES", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")
  );
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** What identifies `pid`'s process among those that ever had the number: its start time. Null where unreadable. */
export async function processStart(pid: number): Promise<string | null> {
  try {
    if (process.platform === "linux") {
      const fields = await readFile(`/proc/${pid}/stat`, "utf-8");
      return fields.slice(fields.lastIndexOf(")") + 2).split(" ")[19] ?? null;
    }
    if (process.platform === "win32") return null;
    const ps = await promisify(execFile)("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf-8",
      env: { ...process.env, LC_ALL: "C" },
    });
    return ps.stdout.trim() || null;
  } catch {
    return null;
  }
}

/** The text of `path` when it names a regular file, else null; a link is never followed, a FIFO never waited on. */
export async function readPlainFile(path: string): Promise<string | null> {
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    return (await handle.stat()).isFile() ? await handle.readFile("utf-8") : null;
  } finally {
    await handle.close();
  }
}

async function recordedStart(file: string, pid: number): Promise<string | null> {
  try {
    const [owner, ...start] = ((await readPlainFile(`${file}.start`)) ?? "").split("\n");
    return Number(owner) === pid && start.length > 0 ? start.join("\n") : null;
  } catch {
    return null;
  }
}

export async function replaceOwnFile(path: string, content: string): Promise<void> {
  await rm(path, { force: true });
  await replaceFileAtomicallyAsync(path, content, undefined, undefined, { durable: false });
}

async function recordStart(file: string): Promise<void> {
  const start = await processStart(process.pid);
  if (start) await replaceOwnFile(`${file}.start`, `${process.pid}\n${start}`);
}

/** Whether `pid` still runs the process that took `file`: its recorded start matches, else the lock postdates boot. */
async function holdsLock(file: string, pid: number): Promise<boolean> {
  if (!alive(pid)) return false;
  const recorded = await recordedStart(file, pid);
  if (recorded !== null) {
    const now = await processStart(pid);
    return now === null || now === recorded;
  }
  try {
    return (await stat(file)).mtimeMs > Date.now() - (uptime() + 60) * 1000;
  } catch {
    return true;
  }
}

/** The pid in `file`; null when there is no file, NaN when it holds no pid or is no plain file (so it reads as dead). */
async function ownerOf(file: string): Promise<number | null> {
  try {
    const text = await readPlainFile(file);
    return text !== null && /^\d+$/.test(text) ? Number(text) : Number.NaN;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT") return null;
    if (["ELOOP", "EMLINK"].includes(code)) return Number.NaN;
    throw error;
  }
}

/** An empty lock younger than two seconds is a claim between create and write, not a dead owner's. */
async function beingTaken(file: string): Promise<boolean> {
  try {
    const { size, mtimeMs } = await stat(file);
    return size === 0 && Date.now() - mtimeMs < 2_000;
  } catch {
    return false;
  }
}

async function deadHolder(file: string, pid: number): Promise<boolean> {
  return !(await holdsLock(file, pid)) && !(await beingTaken(file));
}

/** Takes `file` if nobody holds it: linked in whole, or created in place where links fail. */
async function claim(file: string, self?: Taker): Promise<boolean> {
  const draft = `${file}-${process.pid}-${randomUUID()}.tmp`;
  const pid = String(process.pid);
  await writeFile(draft, pid);
  try {
    try {
      await link(draft, file).catch((error: unknown) => {
        if (!cannotHardLink(error)) throw error;
        return writeFile(file, pid, { flag: "wx" });
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    if (self) self.phase = "linked";
    try {
      await recordStart(file);
      return true;
    } catch (error) {
      await releaseOwn(file);
      throw error;
    }
  } finally {
    await rm(draft, { force: true });
  }
}

/** Removes `file` only while it names this process, so a release never takes a later owner's lock. */
async function releaseOwn(file: string, stillOurs?: () => Promise<boolean>): Promise<void> {
  for (const path of [`${file}.start`, file]) {
    if ((await ownerOf(file)) !== process.pid || (stillOurs && !(await stillOurs()))) return;
    await rm(path, { force: true });
  }
}

/**
 * Removes a dead owner's lock under an evict lock, re-reading the owner so a live owner's lock survives. False only
 * while a live evictor holds it. ponytail: a crashed evictor's lock is cleared unguarded; a race may give two owners.
 */
async function evictDeadOwner(
  file: string,
  onlyTakerHere: () => Promise<boolean>,
): Promise<boolean> {
  const evictor = `${file}.evict`;
  if (!(await claim(evictor))) {
    const holder = await ownerOf(evictor);
    const leftByThisProcess = holder === process.pid && (await onlyTakerHere());
    if (holder === null || (!leftByThisProcess && !(await deadHolder(evictor, holder))))
      return false;
    await rm(evictor, { force: true });
    return true;
  }
  try {
    const pid = await ownerOf(file);
    if (pid !== null && (await deadHolder(file, pid))) {
      await rm(`${file}.start`, { force: true });
      await rm(file, { force: true });
    }
    return true;
  } finally {
    await releaseOwn(evictor);
  }
}

/** The owner's url sits beside owner.pid, so readers of owner.pid from older versions see no change. */
async function advertise(urlFile: string, url: string | undefined): Promise<void> {
  if (!url) return rm(urlFile, { force: true });
  await replaceFileAtomicallyAsync(
    urlFile,
    JSON.stringify({ pid: process.pid, url }),
    undefined,
    undefined,
    { durable: false },
  );
}

/** The url `pid` advertised, only while `pid` is alive and still holds `file`. */
async function servedBy(file: string, urlFile: string, pid: number): Promise<string | undefined> {
  try {
    const said = JSON.parse((await readPlainFile(urlFile)) ?? "") as {
      pid?: unknown;
      url?: unknown;
    };
    const live = said.pid === pid && (await holdsLock(file, pid)) && (await ownerOf(file)) === pid;
    return live && typeof said.url === "string" ? said.url : undefined;
  } catch {
    return undefined;
  }
}

type Attempt = "claimed" | "retry" | "wait";

type Taker = {
  home: string;
  id: string;
  phase: "taking" | "linked" | "held";
  overlap: boolean;
  probing?: boolean;
};

function takers() {
  const shared = globalThis as { [key: symbol]: Set<Taker> | undefined };
  return (shared[Symbol.for("hyperframes.history.takers")] ??= new Set<Taker>());
}

function enter(home: string, id: string): Taker {
  const self: Taker = { home, id, phase: "taking", overlap: false };
  for (const other of takers()) {
    if (other.id === id || other.home === home) self.overlap = other.overlap = true;
  }
  takers().add(self);
  return self;
}

async function folderIdentity(home: string): Promise<string> {
  const { dev, ino } = await stat(home, { bigint: true });
  return `${dev}:${ino}`;
}

async function folderIdentityUnlessGone(home: string): Promise<string | null> {
  try {
    return await folderIdentity(home);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

async function couldHold(other: Taker, id: string): Promise<boolean> {
  if (other.probing) return true;
  other.probing = true;
  try {
    const current = await folderIdentityUnlessGone(other.home);
    return current === id || (current === null && other.phase !== "held");
  } catch {
    return true;
  } finally {
    other.probing = false;
  }
}

function canReleaseFolder(held: Taker, current: string): boolean {
  for (const other of takers()) {
    if (other === held || other.phase === "taking") continue;
    const samePath = other.home === held.home;
    const sameFolder = other.id === current;
    if (samePath && sameFolder) return false;
    if (current !== held.id && (samePath || sameFolder)) return false;
  }
  return true;
}

async function alone(self: Taker) {
  if (self.overlap) return false;
  for (const other of takers()) {
    if (!takers().has(self)) return false;
    if (other === self) continue;
    if (await Promise.race([couldHold(other, self.id), delay(100, true, { ref: false })]))
      return false;
  }
  return (await folderIdentity(self.home).catch(() => null)) === self.id && !self.overlap;
}

async function rollbackClaim(file: string, home: string, lock: string): Promise<void> {
  for (let retry = 0; ; retry++) {
    try {
      await releaseOwn(file, async () => (await folderIdentityUnlessGone(home)) === lock);
      return;
    } catch (cleanupError) {
      const code = (cleanupError as NodeJS.ErrnoException).code;
      if (retry >= 3 || (code !== "EBUSY" && !busyOnWindows(cleanupError))) throw cleanupError;
      await delay(50);
    }
  }
}

async function attemptAsTaker(
  home: string,
  file: string,
  urlFile: string,
  deadline: number,
): Promise<Taker | "retry" | "wait"> {
  const self = enter(home, await folderIdentity(home));
  let held = false;
  try {
    const next = await attemptClaim(file, urlFile, deadline, self);
    if (next !== "claimed") return next;
    try {
      const current = await folderIdentityUnlessGone(home);
      if (current !== null && (current !== self.id || (await ownerOf(file)) !== process.pid))
        return "retry";
      if (current !== null) self.phase = "held";
      held = true;
      return self;
    } catch (error) {
      await rollbackClaim(file, home, self.id);
      throw error;
    }
  } finally {
    if (!held) takers().delete(self);
  }
}

async function claimOrBusy(file: string, urlFile: string, self: Taker): Promise<boolean> {
  try {
    return await claim(file, self);
  } catch (error) {
    const pid = mayOnlyRead(error) ? await ownerOf(file) : null;
    if (pid === null || (await deadHolder(file, pid))) throw error;
    throw new HistoryBusyError(pid, await servedBy(file, urlFile, pid));
  }
}

async function attemptClaim(
  file: string,
  urlFile: string,
  deadline: number,
  self: Taker,
): Promise<Attempt> {
  const onlyTakerHere = () => alone(self);
  if (await claimOrBusy(file, urlFile, self)) return "claimed";
  const pid = await ownerOf(file);
  if (pid === null) return "retry";
  const leftByThisProcess =
    pid === process.pid && (await holdsLock(file, pid)) && (await onlyTakerHere());
  if (leftByThisProcess) {
    await releaseOwn(file, onlyTakerHere);
    return "retry";
  }
  if ((await deadHolder(file, pid)) && (await evictDeadOwner(file, onlyTakerHere))) return "retry";
  if (Date.now() >= deadline) throw new HistoryBusyError(pid, await servedBy(file, urlFile, pid));
  return "wait";
}

/**
 * One process at a time keeps a project's history open (a second opener would fork the log). Waits up to `waitMs`
 * for the owner to close, takes over a dead owner's lock. `url` is where this process serves the history's routes.
 */
export async function takeHistoryOwnership(
  home: string,
  waitMs: number,
  url?: string,
): Promise<(mode?: "movedToTrash") => Promise<void>> {
  home = resolve(home);
  const file = join(home, "owner.pid");
  const urlFile = join(home, "owner-url.json");
  const deadline = Date.now() + waitMs;
  await mkdir(home, { recursive: true });
  let held: Taker;
  for (;;) {
    try {
      const next = await attemptAsTaker(home, file, urlFile, deadline);
      if (typeof next !== "string") {
        held = next;
        break;
      }
      if (next === "retry") continue;
    } catch (error) {
      if (!busyOnWindows(error) || Date.now() >= deadline) throw error;
    }
    await delay(50);
  }
  const release = async (mode?: "movedToTrash") => {
    const retry = !takers().has(held);
    if (retry) held = enter(held.home, held.id);
    let selected: string | undefined;
    const mayReleaseHere = async () => {
      const current = await folderIdentityUnlessGone(home);
      if (retry && held.overlap) throw new HistoryBusyError(process.pid);
      if (!current) return false;
      selected ??= current;
      if (current !== selected) return false;
      return canReleaseFolder(held, current);
    };
    try {
      if (mode !== "movedToTrash" && (await mayReleaseHere())) {
        if ((await servedBy(file, urlFile, process.pid)) && (await mayReleaseHere()))
          await rm(urlFile, { force: true });
        await releaseOwn(file, mayReleaseHere);
      }
    } finally {
      takers().delete(held);
    }
  };
  try {
    await advertise(urlFile, url);
  } catch (error) {
    await release();
    throw error;
  }
  let released: Promise<void> | undefined;
  return (mode) =>
    (released ??= release(mode).catch((error: unknown) => {
      released = undefined;
      throw error;
    }));
}
