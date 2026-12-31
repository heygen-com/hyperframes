import { randomUUID } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import * as fs from "node:fs/promises";
import { basename, join, sep } from "node:path";
import {
  cannotHardLink,
  createStagingDirAsync,
  replaceFileAtomicallyAsync,
} from "@hyperframes/core/atomic-file";
import { fileId } from "@hyperframes/core/file-id";
import { renameWithRetryAsync } from "@hyperframes/core/rename-retry";

type Published = {
  pid?: "owner" | "evictor";
  start?: boolean;
  url?: boolean;
  taken?: number;
  /** The last step on this claim: releases and take-backs run one after another. */
  turn?: Promise<unknown>;
};
const retired = new Map<string, Published>();
const held = new Map<string, Published>();
function inTurn<T>(records: Published, step: () => Promise<T>): Promise<T> {
  const result = (records.turn ?? Promise.resolve()).then(step);
  records.turn = result.catch(() => undefined);
  return result;
}

/** Windows refuses a rename while another opener reads the file, so this waits that out. */
const move = (from: string, to: string) => renameWithRetryAsync(from, to, { rename: fs.rename });

const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const missing = (error: unknown) => code(error) === "ENOENT" || code(error) === "ENOTDIR";

async function matches(path: string, token: string, owner: Owner) {
  try {
    if (!(await fs.lstat(path)).isDirectory()) return false;
    const marker = join(path, "token");
    return (await fs.lstat(marker)).size === token.length && (await owner.read(marker)) === token;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

async function removeEmpty(dir: string) {
  try {
    await fs.rmdir(dir);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(code(error) ?? "")) throw error;
  }
}

const leaveToNextSweep = () => undefined;

async function publish(source: string, file: string, fallback?: () => Promise<void>) {
  try {
    await fs.link(source, file).catch(async (error: unknown) => {
      if (!cannotHardLink(error) || !(await fs.lstat(source)).isFile()) throw error;
      return fallback ? fallback() : fs.copyFile(source, file, constants.COPYFILE_EXCL);
    });
    return true;
  } catch (error) {
    if (code(error) === "EEXIST") return false;
    throw error;
  }
}

// The destination exists only in the folder that won this token.
async function withdraw(path: string, file: string) {
  try {
    if ((await fs.lstat(file)).isDirectory())
      throw Object.assign(new Error("EISDIR: " + file), { code: "EISDIR" });
    // A rename onto another link of the same file does nothing, so drop an earlier withdrawn copy first.
    await fs.rm(join(path, basename(file)), { force: true });
    await move(file, join(path, basename(file)));
    return true;
  } catch (error) {
    if (!missing(error)) throw error;
    return false;
  }
}

export type Owner = {
  read: (file: string) => Promise<string | null>;
  start: string | null;
  live: (file: string, pid: number) => Promise<boolean>;
  file: string;
  urlFile: string;
  pid: (file: string) => Promise<number | null>;
};

async function discard(released: string, token: string, owner: Owner) {
  if (!(await matches(released, token, owner))) return removeEmpty(released);
  // The token goes last: without it a sweep after a crash cannot tell whose leftovers these are.
  const entries = (await fs.readdir(released)).filter((entry) => entry !== "token");
  for (const entry of [...entries, "token"]) await fs.rm(join(released, entry), { force: true });
  await fs.rmdir(released);
}

async function installRecord(path: string, file: string, value: string) {
  const draft = join(path, basename(file));
  await replaceFileAtomicallyAsync(draft, value, undefined, undefined, { durable: false });
  await move(draft, file);
}

export function pidFileId(stat: BigIntStats) {
  const id = fileId(stat);
  return id === null ? null : `${id}:${stat.birthtimeNs}`;
}

async function writeExclusivePid(path: string, file: string, start: string) {
  const slot = await fs.open(file, "wx");
  try {
    const id = pidFileId(await slot.stat({ bigint: true }));
    if (id) await installRecord(path, file + ".start", start + "\n" + id);
    await slot.writeFile(String(process.pid));
  } finally {
    await slot.close();
  }
}

async function publishPid(path: string, file: string, owner: Owner) {
  const pid = join(path, "pid");
  const { start } = owner;
  if (process.platform !== "win32" || !start) return publish(pid, file);
  try {
    await fs.lstat(file);
    return false;
  } catch (error) {
    if (!missing(error)) throw error;
  }
  await installRecord(path, file + ".start", start);
  return publish(pid, file, () => writeExclusivePid(path, file, start));
}

async function releasePid(path: string, file: string, owner: Owner) {
  const pid = await owner.pid(file);
  if (pid === process.pid) return pid;
  if (pid === null && (await publishPid(path, file, owner)))
    return process.platform === "win32" ? owner.pid(file) : process.pid;
  // POSIX resolves each component during open. Keep .. literal so the token must exist.
  if (process.platform !== "win32") return owner.pid(`${path}/../../${basename(file)}`);
  const check = join(path, randomUUID());
  if (!(await publish(file, check))) return null;
  return (await fs.lstat(check)).isFile() ? owner.pid(check) : Number.NaN;
}

async function withdrawPid(path: string, file: string, start = true) {
  if (start && process.platform !== "win32") await withdraw(path, file + ".start");
  const removed = await withdraw(path, file);
  if (removed && start && process.platform === "win32") await withdraw(path, file + ".start");
  return removed;
}

async function releaseRecords(path: string, owner: Owner, published: Published) {
  if (!published.pid) return true;
  const file = published.pid === "owner" ? owner.file : owner.file + ".evict";
  const pid = await releasePid(path, file, owner);
  if (pid !== process.pid) return pid !== null;
  if (published.url) await withdraw(path, owner.urlFile);
  const removed = await withdrawPid(path, file, !!published.start);
  if (removed) published.pid = undefined;
  return removed;
}

// A dead claimant may have lost its marker. Detach only its unique path and verify before deletion.
async function detach(
  dir: string,
  token: string,
  owner: Owner,
  published: Published,
  dead: boolean,
) {
  const path = join(dir, token);
  if (!dead && !(await matches(path, token, owner))) return null;
  if (!(await releaseRecords(path, owner, published))) return null;
  const released = dir + "-" + (dead ? randomUUID() : token) + ".released";
  await move(path, released);
  return released;
}

function holder(dir: string, token: string, owner: Owner, published: Published = {}) {
  const path = join(dir, token);
  const taken = published.taken;
  const owns = () => matches(path, token, owner);
  return {
    owns,
    start: owner.start,
    async record(file: string, value?: string) {
      if (value === undefined) return withdraw(path, file);
      await installRecord(path, file, value);
      if (file === owner.urlFile) published.url = true;
      else published.start = true;
    },
    withdrawPid: (file: string) => withdrawPid(path, file),
    async publish(evicting = false) {
      const file = evicting ? owner.file + ".evict" : owner.file;
      if (!(await publishPid(path, file, owner))) return false;
      if (process.platform === "win32" && owner.start) published.start = true;
      published.pid = evicting ? "evictor" : "owner";
      return (
        process.platform !== "win32" || ((await owner.pid(file)) === process.pid && (await owns()))
      );
    },
    close: (dead = false) => inTurn(published, () => release(dead)),
  };

  async function release(dead: boolean) {
    if (published.taken !== taken) return;
    retired.delete(token);
    let finished = false;
    try {
      const released = await detach(dir, token, owner, published, dead);
      if (released === null) return;
      finished = true;
      held.delete(token);
      await discard(released, token, owner).catch(leaveToNextSweep);
      await removeEmpty(dir).catch(leaveToNextSweep);
    } catch (error) {
      if (!missing(error)) throw error;
    } finally {
      if (!finished && !dead) retired.set(token, published);
    }
  }
}

export type OwnerClaim = ReturnType<typeof holder>;

const TOKEN = /^\d+-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;

/** What the claim folder holds: claims, and anything a file browser or a sync tool left there. */
async function readClaims(dir: string): Promise<{ claims: string[]; strays: string[] }> {
  try {
    if (!(await fs.lstat(dir)).isDirectory()) throw new Error("Expected a history claim directory");
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const isClaim = (entry: (typeof entries)[number]) =>
      entry.isDirectory() && TOKEN.test(entry.name);
    return {
      claims: entries.filter(isClaim).map((entry) => entry.name),
      strays: entries.filter((entry) => !isClaim(entry)).map((entry) => entry.name),
    };
  } catch (error) {
    if (missing(error)) return { claims: [], strays: [] };
    throw error;
  }
}

/** One by one, never the folder: another opener may put its live claim there meanwhile. Straight into `home`, which
 * every user of a shared history can write; a folder made here would be its first user's alone. */
async function setStraysAside(home: string, dir: string, strays: string[]) {
  for (const name of strays) {
    try {
      await move(
        join(dir, name),
        join(home, `owner.claim-stray-${randomUUID()}-${name.slice(-60)}`),
      );
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
}

const claimPid = (name: string) => Number(name.split("-")[0]);

async function existingOwner(home: string, dir: string, owner: Owner): Promise<number | undefined> {
  const { claims, strays } = await readClaims(dir);
  for (const name of claims) {
    if (retired.has(name)) {
      await holder(dir, name, owner, retired.get(name)).close();
      if ((await readClaims(dir)).claims.includes(name)) return claimPid(name);
      return existingOwner(home, dir, owner); // the folder may have been swapped for another holder's
    }
    if (await owner.live(join(dir, name, "token"), claimPid(name))) return claimPid(name);
    await holder(dir, name, owner).close(true);
  }
  await setStraysAside(home, dir, strays);
  await removeEmpty(dir);
}

async function discardStale(dir: string, token: string, owner: Owner) {
  const pid = token.match(/^(\d+)-[\da-f-]{36}$/)?.[1];
  if (pid && !(await owner.live(dir, Number(pid)))) await discard(dir, token, owner);
}

async function sweep(home: string, owner: Owner) {
  const sibling = /^owner\.(?:pid-(\d+)-[\da-f]{24}|claim-(?:\d+-)?[\da-f-]{36}\.released)$/;
  for (const name of await fs.readdir(home)) {
    const match = sibling.exec(name);
    if (match) await sweepOne(join(home, name), match[1], owner).catch(() => undefined);
  }
}

async function sweepOne(dir: string, draft: string | undefined, owner: Owner) {
  if (!(await fs.lstat(dir)).isDirectory()) return;
  if (draft === undefined) {
    const token = await owner.read(join(dir, "token")).catch(() => null);
    if (token) await discardStale(dir, token, owner);
  } else {
    if (await owner.live(dir, Number(draft))) return;
    for (const token of (await readClaims(dir)).claims)
      await discardStale(join(dir, token), token, owner);
  }
  await removeEmpty(dir);
}

/** The pid of the claim that `error` says came first, NaN once it is gone; rethrows an error that says otherwise. */
async function winnerOver(dir: string, error: unknown): Promise<number> {
  const lost = ["ENOTEMPTY", "EEXIST"].includes(code(error) ?? "");
  // Windows refuses like this for a taken folder too, so there the claim in it decides.
  const refused =
    process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(code(error) ?? "");
  const winner = lost || refused ? (await readClaims(dir)).claims[0] : undefined;
  if (!lost && winner === undefined) throw error;
  return winner === undefined ? Number.NaN : claimPid(winner);
}

async function shareWithGroup(home: string, draft: string, path: string) {
  if (process.platform === "win32") return;
  const parent = await fs.stat(home);
  if ((parent.mode & 0o070) !== 0o070 || parent.gid !== (await fs.stat(draft)).gid) return;
  await fs.chmod(draft, 0o770);
  await fs.chmod(path, 0o770);
}

export async function reserve(home: string, owner: Owner): Promise<OwnerClaim | number> {
  const dir = join(home, "owner.claim");
  const draft = await createStagingDirAsync(home, `owner.pid-${process.pid}-`);
  const token = process.pid + "-" + randomUUID();
  const path = join(draft, token);
  let published = false;
  try {
    await fs.mkdir(path);
    await shareWithGroup(home, draft, path);
    await fs.writeFile(join(path, "token"), token, { flag: "wx" });
    await fs.writeFile(join(path, "pid"), String(process.pid), { flag: "wx" });
    if (owner.start) await fs.writeFile(join(path, "token.start"), owner.start, { flag: "wx" });
    const busy = await existingOwner(home, dir, owner);
    if (busy !== undefined) return busy;
    await sweep(home, owner).catch(() => undefined);
    try {
      await fs.rename(draft, dir);
    } catch (error) {
      return await winnerOver(dir, error);
    }
    published = true;
    const records: Published = {};
    held.set(token, records);
    return holder(dir, token, owner, records);
  } finally {
    if (!published) await fs.rm(draft, { force: true, recursive: true });
  }
}

/** The claim on `home` this process still holds, for taking it back; undefined when it holds none. */
export async function reclaim(home: string, owner: Owner): Promise<OwnerClaim | undefined> {
  const dir = join(home, "owner.claim");
  const name = (await readClaims(dir)).claims.find((each) => held.has(each) || retired.has(each));
  const records = name === undefined ? undefined : (held.get(name) ?? retired.get(name));
  if (name === undefined || !records) return undefined;
  return inTurn(records, async () => {
    const stillKept = held.has(name) || retired.has(name);
    return stillKept ? takeBack(dir, name, records, owner) : undefined;
  });
}

async function takeBack(dir: string, name: string, records: Published, owner: Owner) {
  const failedRelease = retired.has(name);
  const pid = await owner.pid(owner.file);
  const ours = pid === process.pid || (pid === null && failedRelease);
  if (!ours || !(await matches(join(dir, name), name, owner))) return undefined;
  if (pid === null && !(await holder(dir, name, owner, records).publish())) return undefined;
  retired.delete(name);
  records.taken = (records.taken ?? 0) + 1;
  return holder(dir, name, owner, records);
}

/** Whether `pid` has a claim on `home`, owner.pid aside. */
export async function claimedBy(home: string, pid: number): Promise<boolean> {
  const { claims } = await readClaims(join(home, "owner.claim"));
  return claims.some((name) => claimPid(name) === pid);
}

export function claimUnreadable(home: string, error: unknown): boolean {
  const { path = "" } = error as NodeJS.ErrnoException;
  const dir = join(home, "owner.claim");
  return (
    ["EACCES", "EPERM"].includes(code(error) ?? "") && (path === dir || path.startsWith(dir + sep))
  );
}

/** Moves a dead owner's unreadable claim out of the way; one made in the last `settledMs` may be a new owner's. */
export async function setClaimAside(home: string, settledMs: number): Promise<boolean> {
  const dir = join(home, "owner.claim");
  try {
    const { mtimeMs } = await fs.lstat(dir);
    if (Date.now() - mtimeMs < settledMs) return false;
    const aside = `${dir}-${randomUUID()}.released`;
    await move(dir, aside);
    if ((await fs.lstat(aside)).mtimeMs === mtimeMs) return true;
    await move(aside, dir); // a new owner's claim came in between
    return false;
  } catch (error) {
    if (missing(error)) return true;
    throw error;
  }
}
