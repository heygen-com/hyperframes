import { promises as fs } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createStagingDir } from "@hyperframes/core/atomic-file";
import { AuthError } from "./errors.js";

const STALE_MS = 30_000;

function busy(): AuthError {
  const hint = "Run the command again when other sign-in commands finish.";
  return new AuthError("STORE_BUSY", `Another command is changing your sign-in. ${hint}`, hint);
}

async function discard(dir: string): Promise<void> {
  await fs.rm(join(dir, "record"), { force: true });
  await fs.rmdir(dir);
}

async function retireWriter(lock: string, owner: string): Promise<void> {
  const dir = join(lock, owner);
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory()) return;
  const retired = join(lock, "retired");
  if (dir !== retired) {
    if (!/^writer-[a-z0-9]{6}$/i.test(owner) || Date.now() - stat.mtimeMs < STALE_MS) return;
    // Move only the observed writer. Its last rename can no longer commit.
    await fs.rename(dir, retired);
  }
  // Interrupted cleanup stays reachable by the next command.
  await discard(retired);
  await fs.rmdir(lock);
}

async function reclaim(lock: string): Promise<void> {
  try {
    const [owner, other] = await fs.readdir(lock);
    if (other) return;
    if (owner) await retireWriter(lock, owner);
    else await fs.rmdir(lock);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(code ?? "")) throw err;
  }
}

export async function withStoreLock<T>(
  path: string,
  task: (record: string) => Promise<T>,
): Promise<T> {
  const lock = `${path}.lock`;
  let root = createStagingDir(dirname(lock), basename(lock) + "-");
  const owner = basename(createStagingDir(root, "writer-"));
  const start = performance.now();
  try {
    for (;;) {
      try {
        await fs.rename(root, lock);
        root = lock;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "EPERM" && code !== "EACCES")
          throw err;
        if (performance.now() - start >= STALE_MS + 5_000) throw busy();
        await reclaim(lock);
        await delay(20);
      }
    }
    const dir = join(root, owner);
    const touch = () => {
      const now = new Date();
      return fs.utimes(dir, now, now);
    };
    await touch();
    const timer = setInterval(
      () =>
        void touch().catch(() => {
          // Losing the directory also prevents the final rename.
        }),
      5000,
    );
    timer.unref();
    try {
      return await task(join(dir, "record"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw busy();
      throw err;
    } finally {
      clearInterval(timer);
    }
  } finally {
    try {
      await discard(join(root, owner));
      await fs.rmdir(root);
    } catch {
      // A completed save stays successful if another writer already took over.
    }
  }
}
