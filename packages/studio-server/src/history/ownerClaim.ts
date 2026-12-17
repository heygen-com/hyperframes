import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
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
    if (!(await lstat(path)).isDirectory()) return false;
    const marker = join(path, "token");
    const info = await lstat(marker);
    return (
      info.isFile() && info.size === token.length && (await readFile(marker, "utf8")) === token
    );
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

async function removeEmpty(dir: string) {
  try {
    await rmdir(dir);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(code(error) ?? "")) throw error;
  }
}

async function publish(source: string, file: string) {
  try {
    await link(source, file).catch((error: unknown) => {
      if (!cannotHardLink(error)) throw error;
      return copyFile(source, file, constants.COPYFILE_EXCL);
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
    await rename(file, join(path, basename(file)));
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

type Owner = { file: string; urlFile: string; pid: () => Promise<number | null> };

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
      await rename(draft, file);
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
          await withdraw(path, file);
          if (!(await owns())) return;
          acquired = false;
        }
        const released = path + ".released";
        await rename(path, released);
        finished = true;
        if (await matches(released, token)) await rm(released, { force: true, recursive: true });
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
    if (!(await lstat(dir)).isDirectory()) throw new Error("Expected a history claim directory");
    return await readdir(dir);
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
  if (entries.length !== 1 || !/^\d+-[\da-f-]{36}(\.released)?$/.test(name)) return null;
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
  if (!name.endsWith(".released") && !(await dead(pid))) return pid;
  const path = join(dir, name);
  if (!(await matches(path, name.replace(/\.released$/, "")))) return NaN;
  await rm(path, { force: true, recursive: true });
  await removeEmpty(dir);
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
    await mkdir(path);
    await writeFile(join(path, "token"), token, { flag: "wx" });
    await writeFile(join(path, "pid"), String(process.pid), { flag: "wx" });
    const busy = await existingOwner(dir, owner, dead);
    if (busy !== undefined) return busy;
    try {
      await rename(draft, dir);
    } catch (error) {
      if (await current(dir)) return NaN;
      throw error;
    }
    published = true;
    return holder(dir, token, owner);
  } finally {
    if (!published) await rm(draft, { force: true, recursive: true });
  }
}
