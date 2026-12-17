import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { basename, join } from "node:path";
import {
  cannotHardLink,
  createStagingDir,
  replaceFileAtomicallyAsync,
} from "@hyperframes/core/atomic-file";

const retired = new Map<string, boolean>();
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

type Owner = { file: string; urlFile: string; pid: () => Promise<number | null> };

async function discard(released: string, token: string) {
  if (!(await matches(released, token))) return;
  for (const entry of await fs.readdir(released))
    await fs.rm(join(released, entry), { force: true });
  await fs.rmdir(released);
}

function holder(dir: string, token: string, owner: Owner, acquired = false) {
  const { file, urlFile } = owner;
  const path = join(dir, token);
  const owns = () => matches(path, token);
  return {
    owns,
    async record(file: string, value?: string) {
      if (value === undefined) return withdraw(path, file);
      const draft = join(path, basename(file));
      await replaceFileAtomicallyAsync(draft, value, undefined, undefined, { durable: false });
      await fs.rename(draft, file);
    },
    async publish() {
      acquired = await publish(join(path, "pid"), file);
      return acquired;
    },
    async close() {
      retired.delete(token);
      let finished = false;
      try {
        if (!(await owns())) return;
        if (acquired && (await owner.pid()) === process.pid) {
          await withdraw(path, urlFile);
          await withdraw(path, file + ".start");
          if (!(await withdraw(path, file))) return;
          if (!(await owns())) return;
          acquired = false;
        }
        const released = dir + "-" + token + ".released";
        await fs.rename(path, released);
        finished = true;
        await discard(released, token);
        await removeEmpty(dir);
        return;
      } catch (error) {
        if (!missing(error)) throw error;
      } finally {
        if (!finished) retired.set(token, acquired);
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
    return;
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
  const draft = createStagingDir(home, `owner.pid-${process.pid}-`);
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
      if (await current(dir)) return NaN;
      throw error;
    }
    published = true;
    return holder(dir, token, owner);
  } finally {
    if (!published) await fs.rm(draft, { force: true, recursive: true });
  }
}
