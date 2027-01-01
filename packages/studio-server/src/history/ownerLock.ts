import {
  claimedBy,
  claimUnreadable,
  pidFileId,
  reclaim,
  reserve,
  setClaimAside,
  type Owner,
  type OwnerClaim,
} from "./ownerClaim.js";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { uptime } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { answerWhileAlive, ownStart, stillAnswers } from "./windowsProcessLife.js";
import { replaceFileAtomicallyAsync } from "@hyperframes/core/atomic-file";

const run = promisify(execFile);

export class HistoryBusyError extends Error {
  constructor(
    readonly pid: number,
    readonly url?: string,
  ) {
    const detail = Number.isFinite(pid) ? ` (pid ${pid})` : "";
    super(`This project's history is open in another process${detail}.`);
    this.name = "HistoryBusyError";
  }
}

const WINDOWS_BUSY = new Set(["EPERM", "EBUSY", "EACCES"]);
const TAKING_MS = 2_000;
const BOOT_SLACK_MS = 60_000;
const CREATION_SLACK_MS = 60_000;
const CLOCK_SET_BACK_MS = 24 * 60 * 60_000;
const LET_GO_FIRST_MS = 500;
const START_OF_ANSWERING_OWNER = /^(\d{13}) answers$/;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const NON_BLOCK = constants.O_NONBLOCK ?? 0;
const LINKED = new Set(["ELOOP", "EMLINK"]);
const WRITE_REFUSED = new Set(["EPERM", "EACCES", "EROFS"]);

export function lockBusyOnWindows(error: unknown): boolean {
  return (
    process.platform === "win32" && WINDOWS_BUSY.has((error as NodeJS.ErrnoException).code ?? "")
  );
}

function mayOnlyRead(error: unknown): boolean {
  return (
    !lockBusyOnWindows(error) && WRITE_REFUSED.has((error as NodeJS.ErrnoException).code ?? "")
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
    if (process.platform === "win32") return pid === process.pid ? ownStart : null;
    const ps = await run("ps", ["-o", "lstart=", "-p", String(pid)], {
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
  const handle = await open(path, constants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
  try {
    return (await handle.stat()).isFile() ? await handle.readFile("utf-8") : null;
  } finally {
    await handle.close();
  }
}

/** Versions that read no start on Windows take a bare pid's record as proof of life; they skip this line. */
function recordHead(pid: number): string {
  return process.platform === "win32" ? `${pid} created` : String(pid);
}

async function recordedStart(file: string, pid: number): Promise<string | null> {
  try {
    const record = `${file}.start`;
    const stamp = await stat(record, { bigint: true });
    const lock = await stat(file, { bigint: true });
    const [owner, ...start] = ((await readPlainFile(record)) ?? "").split("\n");
    if (owner !== recordHead(pid) || !start.length) return null;
    if (process.platform === "win32" && start.length === 2) {
      return start[1] === pidFileId(lock) ? start[0]! : null;
    }
    return stamp.mtimeNs < lock.mtimeNs ? null : start.join("\n");
  } catch {
    return null;
  }
}

export async function replaceOwnFile(path: string, content: string): Promise<void> {
  await rm(path, { force: true });
  await replaceFileAtomicallyAsync(path, content, undefined, undefined, { durable: false });
}

/** Whether `pid` still runs the process that took `file`: its recorded start matches, else the lock postdates boot. */
async function holdsLock(file: string, pid: number): Promise<boolean> {
  if (!alive(pid)) return false;
  if (process.platform === "win32") {
    const recorded = await recordedStart(file, pid);
    const answers = recorded?.match(START_OF_ANSWERING_OWNER)?.[1];
    if (answers) return stillAnswers(pid, answers);
    // An older version's owner, or one without a pipe: its age is unknown, and a corrected clock can fake an old lock.
    return pid !== process.pid || createdBeforeLock(file, recorded, Number(ownStart));
  }
  const recorded = await recordedStart(file, pid);
  if (recorded !== null) {
    const now = await processStart(pid);
    return now === null || now === recorded;
  }
  return createdBeforeLock(file, null, null);
}

async function createdBeforeLock(
  file: string,
  recorded: string | null,
  created: number | null,
): Promise<boolean> {
  if (created !== null && recorded !== null && /^\d{13}$/.test(recorded)) {
    return created <= Number(recorded) + CREATION_SLACK_MS;
  }
  try {
    const { mtimeMs } = await stat(file);
    if (created !== null && created <= mtimeMs) return true;
    if (mtimeMs <= Date.now() - uptime() * 1000 - BOOT_SLACK_MS) return false;
    return created === null || created <= mtimeMs + CLOCK_SET_BACK_MS;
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
    if (LINKED.has(code)) return Number.NaN;
    throw error;
  }
}

/** An empty lock younger than TAKING_MS is a claim between create and write, not a dead owner's. */
async function beingTaken(file: string): Promise<boolean> {
  try {
    const entry = await lstat(file);
    return entry.isFile() && entry.size === 0 && Date.now() - entry.mtimeMs < TAKING_MS;
  } catch {
    return false;
  }
}

export async function namesLiveOwner(home: string, pid: number): Promise<boolean> {
  return alive(pid) && (await ownerOf(join(home, "owner.pid")).catch(() => null)) === pid;
}

export async function liveHolder(home: string): Promise<number | null> {
  const file = join(home, "owner.pid");
  const pid = await ownerOf(file);
  if (pid === null || Number.isNaN(pid)) return null;
  return (await holdsLock(file, pid)) ? pid : null;
}

export async function mayStillHold(home: string, pid: number): Promise<boolean> {
  try {
    return (await ownerOf(join(home, "owner.pid"))) === pid || (await claimedBy(home, pid));
  } catch {
    return true;
  }
}

async function deadHolder(file: string, pid: number): Promise<boolean> {
  return !(await holdsLock(file, pid)) && !(await beingTaken(file));
}

/**
 * Removes a dead owner's lock under an evict lock, re-reading the owner so a live owner's lock survives. False only
 * while a live evictor holds it. ponytail: a crashed evictor's lock is cleared unguarded; a race may give two owners.
 */
async function evictDeadOwner(file: string, reservation: OwnerClaim): Promise<boolean> {
  const evictor = `${file}.evict`;
  if (!(await reservation.publish(true))) {
    const holder = await ownerOf(evictor);
    if (holder === null || !(await deadHolder(evictor, holder))) return false;
    await reservation.withdrawPid(evictor);
    return true;
  }
  if (reservation.start) await reservation.record(evictor + ".start", reservation.start);
  const pid = await ownerOf(file);
  if (pid !== null && (await deadHolder(file, pid))) {
    await reservation.withdrawPid(file);
  }
  return true;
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

/** The url `home`'s lock holder serves the history at, only while that process still holds the lock. */
export async function servedHistoryUrl(home: string): Promise<string | undefined> {
  const file = join(home, "owner.pid");
  const pid = await ownerOf(file).catch(() => null);
  return pid === null ? undefined : servedBy(file, join(home, "owner-url.json"), pid);
}

type Attempt = "claimed" | "retry" | "wait";

type Request = {
  file: string;
  urlFile: string;
  deadline: number;
  judgeFrom: number;
  url?: string;
  owner: Owner;
  takeBack: boolean;
};

async function ownerRecord(file: string, urlFile: string): Promise<Owner> {
  const time = await processStart(process.pid);
  const answers = process.platform === "win32" && (await answerWhileAlive()) ? " answers" : "";
  const start = time && `${recordHead(process.pid)}\n${time}${answers}`;
  return { file, urlFile, start, pid: ownerOf, read: readPlainFile, live: holdsLock };
}

/** This process's own claim on `home`, kept after a release that did not finish, advertised again. */
async function takeOwnBack(home: string, request: Request) {
  if (!request.takeBack) return undefined;
  const claim = await reclaim(home, request.owner);
  if (claim) return keepClaimed(claim, request);
  request.takeBack = false;
  return undefined;
}

async function reserveOrBusy(home: string, request: Request) {
  const { file, urlFile, deadline } = request;
  let claim: OwnerClaim | number;
  try {
    claim = await reserve(home, request.owner);
  } catch (error) {
    if (!mayOnlyRead(error)) throw error;
    return refusedReserve(home, request, error);
  }
  if (typeof claim !== "number") return takeReserved(claim, request);
  if (Date.now() >= deadline)
    throw new HistoryBusyError(claim, await servedBy(file, urlFile, claim));
  return "wait" as const;
}

async function refusedReserve(home: string, request: Request, error: unknown): Promise<Attempt> {
  const { file, urlFile, deadline } = request;
  const closed = claimUnreadable(home, error);
  const waits = closed && Date.now() < deadline;
  const pid = await ownerOf(file);
  if (pid !== null && !(await deadHolder(file, pid))) {
    if (waits) return "wait";
    throw new HistoryBusyError(pid, await servedBy(file, urlFile, pid));
  }
  // Only a pid says its owner is dead: a missing or damaged owner.pid may belong to a live one.
  if (closed && Number.isInteger(pid) && (await setClaimAside(home, TAKING_MS))) return "retry";
  if (waits) return "wait";
  throw error;
}

async function attemptClaim(claim: OwnerClaim, request: Request): Promise<Attempt> {
  const { file, urlFile, deadline, judgeFrom } = request;
  if (await claim.publish()) return "claimed";
  const pid = await ownerOf(file);
  if (pid === null) return "retry";
  if (Date.now() < judgeFrom && alive(pid)) return "wait";
  if ((await deadHolder(file, pid)) && (await evictDeadOwner(file, claim))) return "retry";
  if (Date.now() < deadline) return "wait";
  if (await claim.publish()) return "claimed";
  throw new HistoryBusyError(pid, await servedBy(file, urlFile, pid));
}

/** One opener at a time, so the log never forks; `url` is where this process serves the history's routes. */
export async function takeHistoryOwnership(
  home: string,
  waitMs: number,
  url?: string,
  reclaimOwn = false,
): Promise<() => Promise<void>> {
  const file = join(home, "owner.pid");
  const urlFile = join(home, "owner-url.json");
  const asked = Date.now();
  const deadline = asked + waitMs;
  const judgeFrom =
    process.platform === "win32" ? asked + Math.min(waitMs, LET_GO_FIRST_MS) : asked;
  await mkdir(home, { recursive: true });
  const owner = await ownerRecord(file, urlFile);
  const request: Request = { file, urlFile, deadline, judgeFrom, url, owner, takeBack: reclaimOwn };
  for (;;) {
    let next: Attempt | (() => Promise<void>) = "wait";
    try {
      next = (await takeOwnBack(home, request)) ?? (await reserveOrBusy(home, request));
      if (typeof next === "function") return next;
    } catch (error) {
      if (!lockBusyOnWindows(error) || Date.now() >= deadline) throw error;
    }
    if (next === "wait") await new Promise((settle) => setTimeout(settle, 50));
  }
}

async function takeReserved(claim: OwnerClaim, request: Request) {
  let held = false;
  try {
    const next = await attemptClaim(claim, request);
    if (next !== "claimed") return next;
    held = true;
  } finally {
    if (!held) await claim.close();
  }
  return keepClaimed(claim, request);
}

/** Records this process's start and url beside a claim it holds; any failure gives the claim up. */
async function keepClaimed(claim: OwnerClaim, { file, urlFile, url }: Request) {
  let kept = false;
  try {
    if (claim.start) await claim.record(file + ".start", claim.start);
    if ((await ownerOf(file)) !== process.pid || !(await claim.owns()))
      throw new HistoryBusyError(process.pid);
    await claim.record(urlFile, url ? JSON.stringify({ pid: process.pid, url }) : undefined);
    if (!(await claim.owns())) throw new HistoryBusyError(process.pid);
    kept = true;
  } finally {
    if (!kept) await claim.close();
  }
  return releaser(claim);
}

function releaser(claim: OwnerClaim) {
  let released: Promise<void> | undefined;
  return () =>
    (released ??= claim.close().catch((error: unknown) => {
      released = undefined;
      throw error;
    }));
}
