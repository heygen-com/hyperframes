import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { basename, join } from "node:path";
import {
  cannotHardLink,
  createStagingDirAsync,
  replaceFileAtomicallyAsync,
} from "@hyperframes/core/atomic-file";

type Published = {
  pid?: "owner" | "evictor";
  start?: boolean;
  url?: boolean;
  taken?: number;
  /** A release is under way, so this claim can no longer be taken back. */
  releasing?: boolean;
};
const retired = new Map<string, Published>();
const held = new Map<string, Published>();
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

async function publish(source: string, file: string) {
  try {
    await fs.link(source, file).catch(async (error: unknown) => {
      if (!cannotHardLink(error) || !(await fs.lstat(source)).isFile()) throw error;
      return fs.copyFile(source, file, constants.COPYFILE_EXCL);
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
    await fs.rename(file, join(path, basename(file)));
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
  for (const entry of await fs.readdir(released))
    await fs.rm(join(released, entry), { force: true });
  await fs.rmdir(released);
}

async function releasePid(path: string, file: string, owner: Owner) {
  const pid = await owner.pid(file);
  if (pid === process.pid) return pid;
  if (pid === null && (await publish(join(path, "pid"), file))) return process.pid;
  // POSIX resolves each component during open. Keep .. literal so the token must exist.
  if (process.platform !== "win32") return owner.pid(`${path}/../../${basename(file)}`);
  const check = join(path, randomUUID());
  if (!(await publish(file, check))) return null;
  return (await fs.lstat(check)).isFile() ? owner.pid(check) : Number.NaN;
}

async function releaseRecords(path: string, owner: Owner, published: Published) {
  if (!published.pid) return true;
  const file = published.pid === "owner" ? owner.file : owner.file + ".evict";
  const pid = await releasePid(path, file, owner);
  if (pid !== process.pid) return pid !== null;
  if (published.url) await withdraw(path, owner.urlFile);
  if (published.start) await withdraw(path, file + ".start");
  const removed = await withdraw(path, file);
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
  await fs.rename(path, released);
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
      const draft = join(path, basename(file));
      await replaceFileAtomicallyAsync(draft, value, undefined, undefined, { durable: false });
      await fs.rename(draft, file);
      if (file === owner.urlFile) published.url = true;
      else published.start = true;
    },
    async publish(evicting = false) {
      const suffix = evicting ? ".evict" : "";
      if (!(await publish(join(path, "pid"), owner.file + suffix))) return false;
      published.pid = evicting ? "evictor" : "owner";
      return true;
    },
    async close(dead = false) {
      if (published.taken !== taken) return;
      published.releasing = true;
      retired.delete(token);
      let finished = false;
      try {
        const released = await detach(dir, token, owner, published, dead);
        if (released === null) return;
        finished = true;
        held.delete(token);
        await discard(released, token, owner);
        await removeEmpty(dir);
      } catch (error) {
        if (!missing(error)) throw error;
      } finally {
        published.releasing = false;
        if (!finished && !dead) retired.set(token, published);
      }
    },
  };
}

export type OwnerClaim = ReturnType<typeof holder>;

async function readClaim(dir: string) {
  let entries;
  try {
    if (!(await fs.lstat(dir)).isDirectory()) throw new Error("Expected a history claim directory");
    entries = await fs.readdir(dir);
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  const [name] = entries;
  if (!name) await removeEmpty(dir);
  else if (entries.length !== 1 || !/^[^-]*-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(name))
    throw new Error("Unexpected entries in " + dir);
  return name;
}

async function existingOwner(dir: string, owner: Owner) {
  const name = await readClaim(dir);
  if (name === undefined) return;
  const pid = Number(name.split("-")[0]);
  if (retired.has(name)) {
    await holder(dir, name, owner, retired.get(name)).close();
    const remaining = await readClaim(dir);
    return remaining === undefined ? undefined : Number(remaining.split("-")[0]);
  }
  if (await owner.live(join(dir, name, "token"), pid)) return pid;
  await holder(dir, name, owner).close(true);
}

async function discardStale(dir: string, token: string, owner: Owner) {
  const pid = token.match(/^(\d+)-[\da-f-]{36}$/)?.[1];
  if (pid && !(await owner.live(dir, Number(pid)))) await discard(dir, token, owner);
}

async function sweep(home: string, owner: Owner) {
  const sibling = /^owner\.(?:pid-(\d+)-[\da-f]{24}|claim-(?:\d+-)?[\da-f-]{36}\.released)$/;
  for (const name of await fs.readdir(home)) {
    const match = sibling.exec(name);
    if (!match) continue;
    const dir = join(home, name);
    if (!(await fs.lstat(dir)).isDirectory()) continue;
    const draft = match[1];
    if (draft && (await owner.live(dir, Number(draft)))) continue;
    const marker = join(dir, "token");
    const token = draft ? await readClaim(dir) : await owner.read(marker).catch(() => null);
    if (token) await discardStale(draft ? join(dir, token) : dir, token, owner);
    await removeEmpty(dir);
  }
}

export async function reserve(home: string, owner: Owner): Promise<OwnerClaim | number> {
  const dir = join(home, "owner.claim");
  const draft = await createStagingDirAsync(home, `owner.pid-${process.pid}-`);
  const token = process.pid + "-" + randomUUID();
  const path = join(draft, token);
  let published = false;
  try {
    await fs.mkdir(path);
    if (process.platform !== "win32") {
      const parent = await fs.stat(home);
      if ((parent.mode & 0o070) === 0o070 && parent.gid === (await fs.stat(draft)).gid) {
        await fs.chmod(draft, 0o770);
        await fs.chmod(path, 0o770);
      }
    }
    await fs.writeFile(join(path, "token"), token, { flag: "wx" });
    await fs.writeFile(join(path, "pid"), String(process.pid), { flag: "wx" });
    if (owner.start) await fs.writeFile(join(path, "token.start"), owner.start, { flag: "wx" });
    const busy = await existingOwner(dir, owner);
    if (busy !== undefined) return busy;
    await sweep(home, owner).catch(() => undefined);
    try {
      await fs.rename(draft, dir);
    } catch (error) {
      // Windows says EPERM where others say the folder is taken, so there the claim in it decides.
      const lost = ["ENOTEMPTY", "EEXIST"].includes(code(error) ?? "");
      const winner = lost || process.platform === "win32" ? await readClaim(dir) : undefined;
      if (!lost && winner === undefined) throw error;
      return Number(winner?.split("-")[0]);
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
  const name = await readClaim(dir);
  const records = name === undefined ? undefined : (held.get(name) ?? retired.get(name));
  if (name === undefined || !records) return undefined;
  const pid = await owner.pid(owner.file);
  if (pid !== process.pid && pid !== null) return undefined;
  if (!(await matches(join(dir, name), name, owner))) return undefined;
  if (pid === null && !retired.has(name)) return undefined;
  if (pid === null && !(await holder(dir, name, owner, records).publish())) return undefined;
  if (records.releasing) return undefined;
  retired.delete(name);
  records.taken = (records.taken ?? 0) + 1;
  return holder(dir, name, owner, records);
}

/** Whether `pid` has a claim on `home`, owner.pid aside. */
export async function claimedBy(home: string, pid: number): Promise<boolean> {
  return (await readClaim(join(home, "owner.claim")))?.startsWith(`${pid}-`) ?? false;
}
