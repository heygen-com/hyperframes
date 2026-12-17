import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, readFile, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const session = `${process.pid}-${randomUUID()}-`;
const active = new Set<string>();
const code = (error: unknown) => (error as NodeJS.ErrnoException).code;

async function matches(path: string, token: string) {
  try {
    const stat = await lstat(path);
    return stat.isFile() && stat.size === token.length && (await readFile(path, "utf8")) === token;
  } catch (error) {
    if (code(error) === "ENOENT" || code(error) === "ENOTDIR") return false;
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

function holder(dir: string, token: string) {
  const path = join(dir, token);
  const owns = () => matches(path, token);
  return {
    owns,
    async close(cleanup?: (owns: () => Promise<boolean>) => Promise<void>) {
      active.add(token);
      try {
        if (!(await owns())) return;
        await cleanup?.(owns);
        const released = path + ".released";
        try {
          await rename(path, released);
        } catch (error) {
          if (code(error) === "ENOENT" || code(error) === "ENOTDIR") return;
          throw error;
        }
        if (await matches(released, token)) await rm(released, { force: true });
        await removeEmpty(dir);
      } finally {
        active.delete(token);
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
  if (entries.length !== 1 || !/^\d+-[\da-f-]{73}(\.released)?$/.test(name)) return null;
  return name;
}

async function existingOwner(
  dir: string,
  dead: (pid: number) => Promise<boolean>,
  cleanup: (owns: () => Promise<boolean>) => Promise<void>,
): Promise<number | undefined> {
  const name = await readClaim(dir);
  if (name === undefined) return;
  if (name === null) return NaN;
  const pid = Number(name.split("-")[0]);
  if (active.has(name)) return pid;
  if (name.startsWith(session) && !name.endsWith(".released")) {
    await holder(dir, name).close(cleanup);
    return;
  }
  if (!name.endsWith(".released") && !(await dead(pid))) return pid;
  await rm(join(dir, name), { force: true });
  await removeEmpty(dir);
}

// Publish a nonempty directory in one rename. Another claim cannot replace it, even without hard links.
export async function reserve(
  home: string,
  dead: (pid: number) => Promise<boolean>,
  cleanup: (owns: () => Promise<boolean>) => Promise<void>,
): Promise<OwnerClaim | number> {
  const dir = join(home, "owner.claim");
  const busy = await existingOwner(dir, dead, cleanup);
  if (busy !== undefined) return busy;
  const token = session + randomUUID();
  const draft = await mkdtemp(dir + "-");
  try {
    await writeFile(join(draft, token), token, { flag: "wx" });
    active.add(token);
    await rename(draft, dir);
    return holder(dir, token);
  } catch (error) {
    active.delete(token);
    await rm(draft, { force: true, recursive: true });
    if (await current(dir)) return NaN;
    throw error;
  }
}
