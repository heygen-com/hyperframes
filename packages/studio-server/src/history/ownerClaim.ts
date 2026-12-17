import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { basename, join } from "node:path";
import {
  cannotHardLink,
  createStagingDirAsync,
  replaceFileAtomicallyAsync,
} from "@hyperframes/core/atomic-file";

type Published = { pid?: "owner" | "evictor"; start: boolean; url: boolean };
const retired = new Map<string, Published>();
const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const missing = (error: unknown) => code(error) === "ENOENT" || code(error) === "ENOTDIR";

async function matches(path: string, token: string) {
  try {
    if (!(await fs.lstat(path)).isDirectory()) return false;
    const handle = await fs.open(
      join(path, "token"),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const info = await handle.stat();
      return (
        info.isFile() && info.size === token.length && (await handle.readFile("utf8")) === token
      );
    } finally {
      await handle.close();
    }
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
    await fs.link(source, file).catch((error: unknown) => {
      if (!cannotHardLink(error)) throw error;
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
    await fs.rename(file, join(path, basename(file)));
    return true;
  } catch (error) {
    if (!missing(error)) throw error;
    return false;
  }
}

type Owner = { file: string; urlFile: string; pid: (file: string) => Promise<number | null> };

async function discard(released: string, token: string) {
  if (!(await matches(released, token))) return;
  for (const entry of await fs.readdir(released))
    await fs.rm(join(released, entry), { force: true });
  await fs.rmdir(released);
}

async function releaseRecords(
  path: string,
  owner: Owner,
  published: Published,
  recovering: boolean,
) {
  if (published.pid === undefined) return true;
  const file = published.pid === "owner" ? owner.file : owner.file + ".evict";
  if ((await owner.pid(file)) !== process.pid) {
    // A transient replacement can supply a different PID through an already-open handle.
    return recovering && (await owner.pid(file)) !== process.pid;
  }
  if (published.url) await withdraw(path, owner.urlFile);
  if (published.start) await withdraw(path, file + ".start");
  if (!(await withdraw(path, file))) return false;
  published.pid = undefined;
  return true;
}

function holder(
  dir: string,
  token: string,
  owner: Owner,
  published: Published = { start: false, url: false },
) {
  const path = join(dir, token);
  const owns = () => matches(path, token);
  return {
    owns,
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
    async close() {
      const recovering = retired.delete(token);
      let finished = false;
      try {
        if (!(await owns())) return;
        if (!(await releaseRecords(path, owner, published, recovering))) return;
        const released = dir + "-" + token + ".released";
        await fs.rename(path, released);
        finished = true;
        await discard(released, token);
        await removeEmpty(dir);
        return;
      } catch (error) {
        if (!missing(error)) throw error;
      } finally {
        if (!finished) retired.set(token, published);
      }
    },
  };
}

export type OwnerClaim = ReturnType<typeof holder>;

async function current(dir: string) {
  try {
    if (!(await fs.lstat(dir)).isDirectory()) throw new Error("Expected a history claim directory");
    return await fs.readdir(dir);
  } catch (error) {
    if (code(error) === "ENOENT") return;
    throw error;
  }
}

async function readClaim(dir: string) {
  const entries = await current(dir);
  if (!entries) return;
  const [name] = entries;
  if (!name) {
    await removeEmpty(dir);
    return;
  }
  if (entries.length !== 1 || !/^\d+-[\da-f-]{36}$/.test(name)) return null;
  return name;
}

async function existingOwner(dir: string, owner: Owner, dead: (pid: number) => Promise<boolean>) {
  const name = await readClaim(dir);
  if (name === undefined) return;
  if (name === null) return NaN;
  const pid = Number(name.split("-")[0]);
  if (retired.has(name)) {
    await holder(dir, name, owner, retired.get(name)).close();
    const remaining = await readClaim(dir);
    return remaining === undefined ? undefined : Number(remaining?.split("-")[0]);
  }
  if (!(await dead(pid))) return pid;
  await holder(dir, name, owner).close();
}

export async function reserve(
  home: string,
  owner: Owner,
  dead: (pid: number) => Promise<boolean>,
): Promise<OwnerClaim | number> {
  const dir = join(home, "owner.claim");
  const draft = await createStagingDirAsync(home, `owner.pid-${process.pid}-`);
  const token = process.pid + "-" + randomUUID();
  const path = join(draft, token);
  let published = false;
  try {
    await fs.mkdir(path);
    await fs.writeFile(join(path, "token"), token, { flag: "wx" });
    await fs.writeFile(join(path, "pid"), String(process.pid), { flag: "wx" });
    const busy = await existingOwner(dir, owner, dead);
    if (busy !== undefined) return busy;
    try {
      await fs.rename(draft, dir);
    } catch (error) {
      if (code(error) === "ENOTEMPTY" || code(error) === "EEXIST") return NaN;
      throw error;
    }
    published = true;
    return holder(dir, token, owner);
  } finally {
    if (!published) await fs.rm(draft, { force: true, recursive: true });
  }
}
