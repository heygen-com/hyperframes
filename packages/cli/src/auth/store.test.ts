import { spawn } from "node:child_process";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isAuthError } from "./errors.js";
import {
  clearOAuth,
  clearUnreadableStore,
  deleteStore,
  hasPreservedUnknownData,
  logoutEpochOf,
  readStore,
  readStoreSnapshot,
  readStoreSnapshotOrCorrupt,
  sameLogoutEpoch,
  storeGeneration,
  updateStore,
  type Credentials,
} from "./store.js";
import { writeStore } from "./_test-utils.js";

async function makeTmpDir(): Promise<string> {
  return fs.mkdtemp(join(tmpdir(), "hf-auth-store-"));
}

async function localOwner(
  pid: number,
  nonce = "11111111-1111-4111-8111-111111111111",
): Promise<string> {
  let scope: string;
  if (process.platform === "linux") {
    const [boot, ns] = await Promise.all([
      fs
        .readFile("/proc/sys/kernel/random/boot_id", "utf8")
        .then((raw) => raw.trim().replace(/[^a-zA-Z0-9._-]/g, "_"))
        .catch(() => ""),
      fs
        .readlink("/proc/self/ns/pid")
        .then((raw) => raw.replace(/[^a-zA-Z0-9._-]/g, "_"))
        .catch(() => ""),
    ]);
    scope = boot && ns ? `${boot}-${ns}` : "unverified";
  } else {
    scope = hostname().replace(/[^a-zA-Z0-9._-]/g, "_") || "unverified";
  }
  return `${pid}:0:${scope}:${nonce}`;
}

// POSIX file modes don't apply on Windows — `fs.chmod` only toggles the
// read-only bit there, so `stat.mode & 0o777` reports 0o666/0o444
// regardless of what we requested. Skip the mode assertions on win32;
// the 0600/0700 hardening is a Unix concern.
const IS_POSIX = process.platform !== "win32";

describe("auth/store", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await makeTmpDir();
    path = join(dir, "credentials");
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("lets only one of several changes that started from the same state land", async () => {
    const started = await storeGeneration(path);
    const results = await Promise.allSettled(
      ["hg_a", "hg_b", "hg_c", "hg_d"].map((key) =>
        updateStore(started, async () => ({ api_key: key }), path),
      ),
    );

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results.filter((r) => r.status === "rejected"))
      expect((r as PromiseRejectedResult).reason).toMatchObject({ code: "LOGIN_CHANGED" });
  });

  it("applies changes made at the same time one after another, so none is lost", async () => {
    await writeStore({ api_key: "hg_count_0" }, path);
    const bump = async (): Promise<void> => {
      for (;;) {
        try {
          await updateStore(
            await storeGeneration(path),
            async (read) => {
              const n = Number((await read()).credentials.api_key!.split("_").pop());
              await new Promise((tick) => setTimeout(tick, 1));
              return { api_key: `hg_count_${n + 1}` };
            },
            path,
          );
          return;
        } catch (err) {
          if ((err as { code?: string }).code !== "LOGIN_CHANGED") throw err;
        }
      }
    };

    await Promise.all(Array.from({ length: 8 }, bump));

    expect((await readStore(path)).credentials.api_key).toBe("hg_count_8");
    await expect(fs.stat(`${path}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("never returns to an earlier generation, even after a sign-out or an identical write", async () => {
    const seen = [await storeGeneration(path)];
    seen.push(await updateStore(seen.at(-1)!, async () => ({ api_key: "hg_same" }), path));
    seen.push(await updateStore(seen.at(-1)!, async () => ({ api_key: "hg_same" }), path));
    seen.push(await updateStore(seen.at(-1)!, async () => null, path));

    expect(new Set(seen).size).toBe(4);
    await expect(
      updateStore(seen[0]!, async () => ({ api_key: "hg_late" }), path),
    ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
  });

  it("waits for a live owner however long it holds the lock, and takes it once that process is gone", async () => {
    const owner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
    try {
      await fs.writeFile(
        `${path}.lock`,
        await localOwner(owner.pid!, "11111111-1111-4111-8111-111111111101"),
      );
      const long_ago = new Date(Date.now() - 600_000);
      await fs.utimes(`${path}.lock`, long_ago, long_ago);
      const write = updateStore(
        await storeGeneration(path),
        async () => ({ api_key: "hg_after_owner" }),
        path,
      );

      const early = await Promise.race([
        write.then(() => "written"),
        new Promise((wait) => setTimeout(() => wait("waiting"), 300)),
      ]);
      expect(early).toBe("waiting");
      owner.kill();
      await once(owner, "exit");
      await write;
      expect((await readStore(path)).credentials.api_key).toBe("hg_after_owner");
    } finally {
      owner.kill();
    }
  });

  it("serializes competing processes reclaiming a dead lock without overlapping writers", async () => {
    const dead = spawn(process.execPath, ["-e", "process.exit(0)"]);
    await once(dead, "exit");
    await writeStore({ api_key: "hg_count_0" }, path);
    await fs.writeFile(
      `${path}.lock`,
      await localOwner(dead.pid!, "11111111-1111-4111-8111-111111111102"),
    );

    const logPath = join(dir, "lock.log");
    const storeModuleUrl = pathToFileURL(
      resolve(dirname(fileURLToPath(import.meta.url)), "store.ts"),
    ).href;
    // Static script reading parameters from env so no paths are interpolated into code.
    const workerScript = [
      'const fs = await import("node:fs/promises");',
      "const { storeGeneration, updateStore } = await import(process.env.STORE_MODULE_URL);",
      "const storePath = process.env.STORE_PATH;",
      "const logPath = process.env.LOG_PATH;",
      "const id = process.env.WORKER_ID;",
      "for (;;) {",
      "  try {",
      "    await updateStore(await storeGeneration(storePath), async (read) => {",
      "      await fs.appendFile(logPath, `enter:${id}\\n`);",
      '      const n = Number((await read()).credentials.api_key.split("_").pop());',
      "      await new Promise((r) => setTimeout(r, 25));",
      "      await fs.appendFile(logPath, `leave:${id}\\n`);",
      "      return { api_key: `hg_count_${n + 1}` };",
      "    }, storePath);",
      "    break;",
      "  } catch (err) {",
      '    if (err?.code !== "LOGIN_CHANGED") throw err;',
      "  }",
      "}",
    ].join("\n");

    const workers = Array.from({ length: 6 }, (_, i) =>
      spawn("bun", ["-e", workerScript], {
        env: {
          ...process.env,
          STORE_MODULE_URL: storeModuleUrl,
          STORE_PATH: path,
          LOG_PATH: logPath,
          WORKER_ID: String(i),
        },
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    const results = await Promise.all(
      workers.map(async (child) => {
        let stderr = "";
        child.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        const [code] = await once(child, "exit");
        return { code, stderr };
      }),
    );

    for (const r of results) {
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
    }
    expect((await readStore(path)).credentials.api_key).toBe("hg_count_6");

    const events = (await fs.readFile(logPath, "utf8")).trim().split("\n");
    expect(events).toHaveLength(12);
    for (let i = 0; i < events.length; i += 2) {
      const entered = events[i]!.replace(/^enter:/, "");
      const left = events[i + 1]!.replace(/^leave:/, "");
      expect(events[i]).toMatch(/^enter:/);
      expect(events[i + 1]).toMatch(/^leave:/);
      expect(left).toBe(entered);
    }
    await expect(fs.stat(`${path}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(`${path}.lock.reclaim`)).rejects.toMatchObject({ code: "ENOENT" });
  }, 15_000);

  it("does not remove a lock that another owner holds by the time it finishes", async () => {
    await updateStore(
      await storeGeneration(path),
      async () => {
        await fs.writeFile(`${path}.lock`, `${process.pid}:someone-else`);
        return { api_key: "hg_mine" };
      },
      path,
    );

    expect(await fs.readFile(`${path}.lock`, "utf8")).toBe(`${process.pid}:someone-else`);
    await fs.rm(`${path}.lock`);
  });

  it("commits generation and credentials in a single atomic rename without a .gen sidecar", async () => {
    await writeStore({ api_key: "hg_old" }, path);
    const started = await storeGeneration(path);
    const renames: string[] = [];
    const realRename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, "rename").mockImplementation(async (oldPath, newPath) => {
      renames.push(String(newPath));
      return realRename(oldPath, newPath);
    });
    try {
      const nextGen = await updateStore(started, async () => ({ api_key: "hg_new" }), path);
      expect(nextGen).toBe(await storeGeneration(path));
      expect(nextGen).not.toBe(started);
    } finally {
      spy.mockRestore();
    }

    expect(renames).toEqual([path]);
    await expect(fs.stat(`${path}.gen`)).rejects.toMatchObject({ code: "ENOENT" });
    const snap = await readStoreSnapshot(path);
    expect(snap.store.credentials.api_key).toBe("hg_new");
    expect(snap.generation).toBe(await storeGeneration(path));
    const raw = JSON.parse(await fs.readFile(path, "utf8")) as Record<string, unknown>;
    expect(typeof raw["generation"]).toBe("string");
    expect(raw["api_key"]).toBe("hg_new");
  });

  it("leaves credentials and generation untouched when the single atomic rename fails", async () => {
    await writeStore({ api_key: "hg_old" }, path);
    const started = await storeGeneration(path);
    const realRename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, "rename").mockImplementation(async (oldPath, newPath) => {
      if (String(newPath) === path) throw new Error("simulated rename failure");
      return realRename(oldPath, newPath);
    });
    try {
      await expect(updateStore(started, async () => ({ api_key: "hg_new" }), path)).rejects.toThrow(
        /simulated rename failure/,
      );
    } finally {
      spy.mockRestore();
    }

    expect((await readStore(path)).credentials.api_key).toBe("hg_old");
    expect(await storeGeneration(path)).toBe(started);
  });

  it("still reports success when owned-lock cleanup fails after credential commit", async () => {
    await writeStore({ api_key: "hg_old" }, path);
    const started = await storeGeneration(path);
    const realRm = fs.rm.bind(fs);
    const spy = vi.spyOn(fs, "rm").mockImplementation(async (target, opts) => {
      if (String(target) === `${path}.lock`) throw new Error("simulated lock rm failure");
      return realRm(target, opts);
    });
    try {
      const committed = await updateStore(started, async () => ({ api_key: "hg_committed" }), path);
      expect(committed).toBe(await storeGeneration(path));
    } finally {
      spy.mockRestore();
      await fs.rm(`${path}.lock`, { force: true });
    }

    expect((await readStore(path)).credentials.api_key).toBe("hg_committed");
  });

  it("does not install credentials when aborted right before the atomic rename", async () => {
    await writeStore({ api_key: "hg_kept" }, path);
    const started = await storeGeneration(path);
    const stop = new AbortController();
    const realOpen = fs.open.bind(fs);
    const spy = vi.spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
      const fh = await realOpen(target, flags, mode);
      if (String(target).startsWith(`${path}.`) && String(target).endsWith(".tmp")) {
        const realSync = fh.sync.bind(fh);
        fh.sync = async () => {
          await realSync();
          stop.abort(new Error("aborted before rename"));
        };
      }
      return fh;
    });
    try {
      await expect(
        updateStore(started, async () => ({ api_key: "hg_late" }), path, { signal: stop.signal }),
      ).rejects.toThrow("aborted before rename");
    } finally {
      spy.mockRestore();
    }

    expect((await readStore(path)).credentials.api_key).toBe("hg_kept");
    const leftovers = (await fs.readdir(dir)).filter((name) => name.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });

  it("acquires and releases the lock without hard links, and fails closed if O_EXCL is unsupported", async () => {
    const linkSpy = vi
      .spyOn(fs, "link")
      .mockRejectedValue(Object.assign(new Error("hard links unsupported"), { code: "EPERM" }));
    try {
      const started = await storeGeneration(path);
      await updateStore(started, async () => ({ api_key: "hg_no_hardlink" }), path);
      expect((await readStore(path)).credentials.api_key).toBe("hg_no_hardlink");
      expect(linkSpy).not.toHaveBeenCalled();
    } finally {
      linkSpy.mockRestore();
    }

    const realOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
      if (String(target) === `${path}.lock` && flags === "wx") {
        throw Object.assign(new Error("operation not supported"), { code: "EOPNOTSUPP" });
      }
      return realOpen(target, flags, mode);
    });
    try {
      await expect(
        updateStore(await storeGeneration(path), async () => ({ api_key: "hg_fail" }), path),
      ).rejects.toMatchObject({ code: "STORE_LOCK_UNSUPPORTED" });
    } finally {
      openSpy.mockRestore();
    }
  });

  it("rejects a stale write after a full sign-out tombstone advances the generation", async () => {
    const emptyGen = await storeGeneration(path);
    const signedIn = await updateStore(emptyGen, async () => ({ api_key: "hg_one" }), path);
    const signedOut = await updateStore(signedIn, async () => null, path);

    expect(signedOut).not.toBe(emptyGen);
    expect(signedOut).not.toBe(signedIn);
    expect(await readStore(path)).toEqual({ credentials: {}, source: "absent" });
    await expect(fs.stat(`${path}.gen`)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      updateStore(emptyGen, async () => ({ api_key: "hg_stale" }), path),
    ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
  });

  it("never reclaims an empty lock from a paused live initializer, nor an aged empty .reclaim gate", async () => {
    await writeStore({ api_key: "hg_init" }, path);
    const started = await storeGeneration(path);
    let paused!: () => void;
    const atPause = new Promise<void>((resolve) => {
      paused = resolve;
    });
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const realOpen = fs.open.bind(fs);
    let heldOnce = false;
    const spy = vi.spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
      const fh = await realOpen(target, flags, mode);
      if (!heldOnce && String(target) === `${path}.lock` && flags === "wx") {
        heldOnce = true;
        const realWrite = fh.writeFile.bind(fh);
        fh.writeFile = async (data, opts) => {
          paused();
          await gate;
          return realWrite(data, opts);
        };
      }
      return fh;
    });

    const events: string[] = [];
    let w1: Promise<string>;
    let w2: Promise<string>;
    try {
      w1 = updateStore(
        started,
        async () => {
          events.push("w1:enter");
          await new Promise((r) => setTimeout(r, 30));
          events.push("w1:leave");
          return { api_key: "hg_w1" };
        },
        path,
      );
      await atPause;
      const longAgo = new Date(Date.now() - 3_600_000);
      await fs.utimes(`${path}.lock`, longAgo, longAgo);

      w2 = updateStore(
        started,
        async () => {
          events.push("w2:enter");
          return { api_key: "hg_w2" };
        },
        path,
      );
      await new Promise((r) => setTimeout(r, 80));
      expect(events).toEqual([]);
    } finally {
      resume();
      spy.mockRestore();
    }

    await w1;
    await expect(w2).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
    expect(events).toEqual(["w1:enter", "w1:leave"]);
    expect((await readStore(path)).credentials.api_key).toBe("hg_w1");

    const dead = spawn(process.execPath, ["-e", "process.exit(0)"]);
    await once(dead, "exit");
    await fs.writeFile(
      `${path}.lock`,
      await localOwner(dead.pid!, "11111111-1111-4111-8111-111111111103"),
    );
    await fs.writeFile(`${path}.lock.reclaim`, "");
    const longAgo = new Date(Date.now() - 3_600_000);
    await fs.utimes(`${path}.lock.reclaim`, longAgo, longAgo);
    const stop = new AbortController();
    const blocked = updateStore(
      await storeGeneration(path),
      async () => ({ api_key: "hg_never" }),
      path,
      { signal: stop.signal },
    );
    await new Promise((r) => setTimeout(r, 80));
    stop.abort(new Error("still blocked on empty reclaim"));
    await expect(blocked).rejects.toThrow("still blocked on empty reclaim");
    expect((await readStore(path)).credentials.api_key).toBe("hg_w1");
  });

  it("deleteStore runs under the store lock and preserves a tombstone generation", async () => {
    const emptyGen = await storeGeneration(path);
    await writeStore({ api_key: "hg_signed_in" }, path);
    const owner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
    try {
      await fs.writeFile(
        `${path}.lock`,
        await localOwner(owner.pid!, "11111111-1111-4111-8111-111111111104"),
      );
      const clearing = deleteStore(path);
      const early = await Promise.race([
        clearing.then(() => "deleted"),
        new Promise((r) => setTimeout(() => r("waiting"), 80)),
      ]);
      expect(early).toBe("waiting");
      owner.kill();
      await once(owner, "exit");
      await clearing;
    } finally {
      owner.kill();
    }

    expect(await readStore(path)).toEqual({ credentials: {}, source: "absent" });
    await expect(
      updateStore(emptyGen, async () => ({ api_key: "hg_stale_after_delete" }), path),
    ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
  });

  it.skipIf(!IS_POSIX)(
    "deleteStore clears a mode-000 unreadable credential file to a readable tombstone",
    async () => {
      await writeStore({ api_key: "hg_unreadable" }, path);
      await fs.chmod(path, 0o000);
      try {
        await deleteStore(path);
      } finally {
        await fs.chmod(path, 0o600).catch(() => {});
      }
      expect(await readStore(path)).toEqual({ credentials: {}, source: "absent" });
      const onDisk = JSON.parse(await fs.readFile(path, "utf8")) as Record<string, unknown>;
      expect(Object.keys(onDisk)).toEqual(["generation"]);
    },
  );

  it.skipIf(!IS_POSIX)(
    "releases the lock and allows subsequent writes even under a restrictive umask",
    async () => {
      const prevUmask = process.umask(0o777);
      try {
        const g0 = await storeGeneration(path);
        const g1 = await updateStore(g0, async () => ({ api_key: "hg_umask_1" }), path);
        await expect(fs.stat(`${path}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
        await updateStore(g1, async () => ({ api_key: "hg_umask_2" }), path);
        expect((await readStore(path)).credentials.api_key).toBe("hg_umask_2");
      } finally {
        process.umask(prevUmask);
      }
    },
  );

  it("does not reclaim a dead PID lock from a foreign namespace or incomplete owner record", async () => {
    const dead = spawn(process.execPath, ["-e", "process.exit(0)"]);
    await once(dead, "exit");
    await fs.writeFile(
      `${path}.lock`,
      `${dead.pid}:0:other-host-ns:11111111-1111-4111-8111-111111111105`,
    );
    const stop1 = new AbortController();
    const foreign = updateStore(
      await storeGeneration(path),
      async () => ({ api_key: "hg_no" }),
      path,
      {
        signal: stop1.signal,
      },
    );
    await new Promise((r) => setTimeout(r, 60));
    stop1.abort(new Error("foreign scope held"));
    await expect(foreign).rejects.toThrow("foreign scope held");

    await fs.writeFile(`${path}.lock`, `${dead.pid}:incomplete`);
    const stop2 = new AbortController();
    const incomplete = updateStore(
      await storeGeneration(path),
      async () => ({ api_key: "hg_no" }),
      path,
      { signal: stop2.signal },
    );
    await new Promise((r) => setTimeout(r, 60));
    stop2.abort(new Error("incomplete owner held"));
    await expect(incomplete).rejects.toThrow("incomplete owner held");
  });

  it("removes the pending credential temp file when fh.close() fails", async () => {
    await writeStore({ api_key: "hg_before_close_err" }, path);
    const started = await storeGeneration(path);
    const realOpen = fs.open.bind(fs);
    const spy = vi.spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
      const fh = await realOpen(target, flags, mode);
      if (String(target).startsWith(`${path}.`) && String(target).endsWith(".tmp")) {
        const realClose = fh.close.bind(fh);
        let failedOnce = false;
        fh.close = async () => {
          await realClose();
          if (!failedOnce) {
            failedOnce = true;
            throw new Error("simulated close failure");
          }
        };
      }
      return fh;
    });
    try {
      await expect(
        updateStore(started, async () => ({ api_key: "hg_leaked_tmp" }), path),
      ).rejects.toThrow(/simulated close failure/);
    } finally {
      spy.mockRestore();
    }

    expect((await readStore(path)).credentials.api_key).toBe("hg_before_close_err");
    const leftovers = (await fs.readdir(dir)).filter((name) => name.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });

  it("never unlinks a dead .reclaim marker on a stale read and reports STORE_BUSY naming it", async () => {
    const dead = spawn(process.execPath, ["-e", "process.exit(0)"]);
    await once(dead, "exit");
    const deadReclaim = await localOwner(dead.pid!, "11111111-1111-4111-8111-111111111106");
    await fs.writeFile(
      `${path}.lock`,
      await localOwner(dead.pid!, "11111111-1111-4111-8111-111111111107"),
    );
    await fs.writeFile(`${path}.lock.reclaim`, deadReclaim);

    await expect(
      updateStore(await storeGeneration(path), async () => ({ api_key: "hg_x" }), path),
    ).rejects.toMatchObject({
      code: "STORE_BUSY",
      message: expect.stringContaining(`${path}.lock.reclaim`),
      hint: expect.stringContaining(`${path}.lock.reclaim`),
    });
    expect(await fs.readFile(`${path}.lock.reclaim`, "utf8")).toBe(deadReclaim);
  });

  it("deleteStore on an absent store writes a tombstone generation so pending first sign-ins fail closed", async () => {
    const before = await storeGeneration(path);
    expect(before).toBe("absent");
    await deleteStore(path);
    expect(await readStore(path)).toEqual({ credentials: {}, source: "absent" });
    expect(await storeGeneration(path)).not.toBe(before);
    await expect(
      updateStore(before, async () => ({ api_key: "hg_stale_first_login" }), path),
    ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
    expect(await readStore(path)).toEqual({ credentials: {}, source: "absent" });
  });

  it("clearUnreadableStore rethrows unexpected EIO instead of wiping the store", async () => {
    await writeStore({ api_key: "hg_keep_on_eio" }, path);
    const realReadFile = fs.readFile.bind(fs);
    const spy = vi.spyOn(fs, "readFile").mockImplementation(async (target, ...rest) => {
      if (String(target) === path) {
        const err = new Error("simulated I/O error") as NodeJS.ErrnoException;
        err.code = "EIO";
        throw err;
      }
      return (realReadFile as (...a: unknown[]) => Promise<unknown>)(target, ...rest) as never;
    });
    try {
      await expect(clearUnreadableStore(path)).rejects.toMatchObject({ code: "EIO" });
    } finally {
      spy.mockRestore();
    }
    expect((await readStore(path)).credentials.api_key).toBe("hg_keep_on_eio");
  });

  it.skipIf(process.platform !== "linux")(
    "reclaims a lock held by an exited unreaped zombie process on Linux without waiting",
    async () => {
      // Spawn a tiny Python parent that forks a child which exits immediately without being reaped (state Z).
      const parent = spawn(
        "python3",
        [
          "-c",
          "import os, sys, time\npid = os.fork()\nif pid == 0:\n  os._exit(0)\nsys.stdout.write(str(pid) + '\\n')\nsys.stdout.flush()\ntime.sleep(30)\n",
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      let zombiePid = 0;
      try {
        zombiePid = await new Promise<number>((resolvePid, rejectPid) => {
          let buf = "";
          parent.stdout.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            const line = buf.split("\n")[0]?.trim();
            if (line && /^\d+$/.test(line)) resolvePid(Number(line));
          });
          parent.on("error", rejectPid);
          parent.on("exit", () => rejectPid(new Error("zombie helper exited early")));
        });

        // Wait briefly for the forked child to enter state Z.
        const deadline = Date.now() + 2000;
        let isZombie = false;
        while (Date.now() < deadline) {
          const stat = await fs.readFile(`/proc/${zombiePid}/stat`, "utf8").catch(() => "");
          const close = stat.lastIndexOf(")");
          const state =
            close === -1
              ? ""
              : stat
                  .slice(close + 1)
                  .trim()
                  .split(/\s+/)[0];
          if (state === "Z") {
            isZombie = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        expect(isZombie).toBe(true);

        await fs.writeFile(
          `${path}.lock`,
          await localOwner(zombiePid, "11111111-1111-4111-8111-111111111199"),
        );

        const started = await storeGeneration(path);
        const stop = new AbortController();
        const timer = setTimeout(() => stop.abort(new Error("waited on zombie owner")), 2000);
        try {
          await updateStore(started, async () => ({ api_key: "hg_after_zombie" }), path, {
            signal: stop.signal,
          });
        } finally {
          clearTimeout(timer);
        }
        expect((await readStore(path)).credentials.api_key).toBe("hg_after_zombie");
      } finally {
        parent.kill("SIGKILL");
        await once(parent, "exit").catch(() => {});
      }
    },
  );

  it("clearOAuth on an absent or api-key-only store advances generation so stale sign-ins fail closed", async () => {
    const absentBefore = await storeGeneration(path);
    await clearOAuth(path);
    expect(await readStore(path)).toEqual({ credentials: {}, source: "absent" });
    expect(await storeGeneration(path)).not.toBe(absentBefore);
    await expect(
      updateStore(absentBefore, async () => ({ oauth: { access_token: "stale_oauth" } }), path),
    ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });

    await writeStore({ api_key: "hg_only" }, path);
    const keyBefore = await storeGeneration(path);
    await clearOAuth(path);
    expect((await readStore(path)).credentials.api_key).toBe("hg_only");
    expect(await storeGeneration(path)).not.toBe(keyBefore);
    await expect(
      updateStore(
        keyBefore,
        async () => ({ api_key: "hg_only", oauth: { access_token: "stale_oauth_2" } }),
        path,
      ),
    ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
  });

  it("mints a distinct logout epoch on every logout, whatever the file held before", async () => {
    await writeStore({ api_key: "hg_v1" }, path);
    await deleteStore(path);
    const epochAfterDelete = logoutEpochOf(await storeGeneration(path));
    expect(epochAfterDelete).not.toBe("initial");

    await fs.writeFile(path, JSON.stringify({ api_key: "hg_old_writer" }), { mode: 0o600 });
    await deleteStore(path);
    const epochAfterOldWriter = logoutEpochOf(await storeGeneration(path));
    expect(epochAfterOldWriter).not.toBe(epochAfterDelete);
    expect(epochAfterOldWriter.startsWith("legacy-")).toBe(false);

    await fs.writeFile(path, "{corrupt", { mode: 0o600 });
    await updateStore(await storeGeneration(path), async () => null, path, {
      bumpLogoutEpoch: true,
    });
    const epochAfterCorrupt = logoutEpochOf(await storeGeneration(path));
    expect([epochAfterDelete, epochAfterOldWriter]).not.toContain(epochAfterCorrupt);

    const genAfterApiKey = await updateStore(
      await storeGeneration(path),
      async () => ({ api_key: "hg_after_corrupt" }),
      path,
    );
    expect(logoutEpochOf(genAfterApiKey)).toBe(epochAfterCorrupt);
  });

  describe("a file from before logout epochs", () => {
    const writeOld = (fields: Record<string, unknown>) =>
      fs.writeFile(path, JSON.stringify(fields), { mode: 0o600 });

    // fails without the fix: the first new-format write minted a fresh epoch, so it read as a logout.
    it("keeps its inferred epoch through the first ordinary write", async () => {
      await writeOld({ api_key: "hg_legacy_writer" });
      const legacyGen = await storeGeneration(path);
      const written = await updateStore(legacyGen, async () => ({ api_key: "hg_new" }), path);
      expect(logoutEpochOf(written)).toBe(logoutEpochOf(legacyGen));
      expect(sameLogoutEpoch(written, legacyGen)).toBe(true);
    });

    it("gets a fresh epoch from a logout", async () => {
      await writeOld({ api_key: "hg_legacy_writer" });
      const legacyGen = await storeGeneration(path);
      await deleteStore(path);
      expect(sameLogoutEpoch(await storeGeneration(path), legacyGen)).toBe(false);
    });

    it("reads as another epoch once an older writer rewrites it, even for an unrelated field", async () => {
      await writeOld({ api_key: "hg_legacy_writer" });
      const legacyGen = await storeGeneration(path);
      await writeOld({ api_key: "hg_legacy_writer", unrelated: true });
      expect(sameLogoutEpoch(await storeGeneration(path), legacyGen)).toBe(false);
    });

    it("has the same inferred epoch when byte-identical content is restored", async () => {
      await writeOld({ api_key: "hg_legacy_writer" });
      const legacyGen = await storeGeneration(path);
      await writeOld({ api_key: "other" });
      await writeOld({ api_key: "hg_legacy_writer" });
      expect(logoutEpochOf(await storeGeneration(path))).toBe(logoutEpochOf(legacyGen));
    });

    it("round-trips the inferred epoch through the generation parser", async () => {
      await writeOld({ api_key: "hg_legacy_writer" });
      const epoch = logoutEpochOf(await storeGeneration(path));
      expect(epoch).not.toMatch(/[:/]/);
      expect(logoutEpochOf(`${epoch}/w:tag`)).toBe(epoch);
    });

    it("keeps absent as the initial epoch and gives a corrupt file a fresh one on its first write", async () => {
      expect(logoutEpochOf("absent")).toBe("initial");
      await fs.writeFile(path, "{corrupt", { mode: 0o600 });
      const corruptGen = await storeGeneration(path);
      const written = await updateStore(corruptGen, async () => ({ api_key: "hg_ok" }), path);
      expect(sameLogoutEpoch(written, corruptGen)).toBe(false);
      expect(logoutEpochOf(written)).not.toBe("initial");
    });
  });

  it("clearOAuth removes the matching OAuth grant while keeping a concurrent API key and leaves a replacement OAuth login intact", async () => {
    await writeStore(
      {
        api_key: "hg_old",
        oauth: { access_token: "at_old", refresh_token: "rt_old", login_id: "login-a" },
      },
      path,
    );
    const oldOAuth = (await readStore(path)).credentials.oauth!;
    // Concurrent API-key-only write changes the store generation while the same OAuth grant remains.
    await updateStore(
      await storeGeneration(path),
      async (read) => ({ ...(await read()).credentials, api_key: "hg_new" }),
      path,
    );
    expect(await clearOAuth(path, oldOAuth)).toBe("cleared");
    const afterKeyChange = await readStore(path);
    expect(afterKeyChange.credentials.oauth).toBeUndefined();
    expect(afterKeyChange.credentials.api_key).toBe("hg_new");

    // Replacement OAuth login must remain in place when clearing the earlier revoked grant.
    await updateStore(
      await storeGeneration(path),
      async (read) => ({
        ...(await read()).credentials,
        oauth: { access_token: "at_b", refresh_token: "rt_b", login_id: "login-b" },
      }),
      path,
    );
    expect(await clearOAuth(path, oldOAuth)).toBe("login_changed");
    const afterReplacement = await readStore(path);
    expect(afterReplacement.credentials.oauth?.login_id).toBe("login-b");
    expect(afterReplacement.credentials.api_key).toBe("hg_new");
  });

  it.skipIf(process.platform !== "linux")(
    "disables automatic dead-lock reclaim on Linux when PID namespace locality cannot be verified",
    async () => {
      const dead = spawn(process.execPath, ["-e", "process.exit(0)"]);
      await once(dead, "exit");
      const host = hostname().replace(/[^a-zA-Z0-9._-]/g, "_") || "local";
      await fs.writeFile(
        `${path}.lock`,
        `${dead.pid}:0:${host}:11111111-1111-4111-8111-111111111108`,
      );
      const spy = vi.spyOn(fs, "readlink").mockRejectedValue(new Error("EACCES"));
      const stop = new AbortController();
      try {
        const blocked = updateStore(
          await storeGeneration(path),
          async () => ({ api_key: "hg_no_reclaim" }),
          path,
          { signal: stop.signal },
        );
        await new Promise((r) => setTimeout(r, 60));
        stop.abort(new Error("unverified scope held"));
        await expect(blocked).rejects.toThrow("unverified scope held");
      } finally {
        spy.mockRestore();
      }
    },
  );

  it.skipIf(!IS_POSIX)(
    "creates a nested config directory under a restrictive umask without altering existing parents",
    async () => {
      const parentBefore = (await fs.stat(dir)).mode & 0o777;
      const nestedPath = join(dir, "nested", "deep", "cfg", "credentials");
      const prevUmask = process.umask(0o777);
      try {
        await updateStore("absent", async () => ({ api_key: "hg_nested_umask" }), nestedPath);
      } finally {
        process.umask(prevUmask);
      }
      expect((await readStore(nestedPath)).credentials.api_key).toBe("hg_nested_umask");
      expect((await fs.stat(join(dir, "nested"))).mode & 0o777).toBe(0o700);
      expect((await fs.stat(join(dir, "nested", "deep", "cfg"))).mode & 0o777).toBe(0o700);
      expect((await fs.stat(dir)).mode & 0o777).toBe(parentBefore);
      await expect(fs.stat(`${nestedPath}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("enforces store.ts as the sole writer to the credentials path across packages/cli/src", async () => {
    const cliSrcRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const storeFile = resolve(cliSrcRoot, "auth/store.ts");
    const storeSource = await fs.readFile(storeFile, "utf8");
    expect(storeSource).not.toMatch(/export\s+async\s+function\s+writeStore\b/);

    const files: string[] = [];
    const walk = async (cur: string): Promise<void> => {
      for (const entry of await fs.readdir(cur, { withFileTypes: true })) {
        const full = join(cur, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (
          /\.(ts|mts|js|mjs)$/.test(entry.name) &&
          !/\.test\./.test(entry.name) &&
          entry.name !== "_test-utils.ts" &&
          full !== storeFile
        ) {
          files.push(full);
        }
      }
    };
    await walk(cliSrcRoot);
    expect(files.length).toBeGreaterThan(20);

    const FS_MUTATION_RE =
      /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|rename|renameSync|unlink|unlinkSync|rm|rmSync|createWriteStream|truncate|truncateSync)\s*\(|\b(?:open|openSync)\s*\([^)]*,\s*(?:["'][^"'r]|O_CREAT|O_WRONLY|O_RDWR|O_TRUNC|O_APPEND)/;
    const DIRECT_CREDENTIAL_MUTATION_RE =
      /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|rename|renameSync|unlink|unlinkSync|rm|rmSync|createWriteStream|truncate|truncateSync)\s*\([^)]*(?:credentialPath|CREDENTIAL_FILENAME|["'`]credentials["'`])/;
    const UNCONDITIONAL_FENCE_RE = /\ballowIf\s*:\s*(?:async\s*)?\([^)]*\)\s*=>\s*true\b/;
    const violations: string[] = [];
    for (const file of files) {
      const text = await fs.readFile(file, "utf8");
      if (/\bwriteStore\b/.test(text)) violations.push(`${file}: references removed writeStore`);
      if (UNCONDITIONAL_FENCE_RE.test(text)) {
        violations.push(`${file}: unconditional allowIf(() => true) updateStore fence`);
      }
      if (DIRECT_CREDENTIAL_MUTATION_RE.test(text)) {
        violations.push(`${file}: direct fs mutation on credentials path`);
      }
      if (/\bcredentialPath\b/.test(text) && FS_MUTATION_RE.test(text)) {
        violations.push(`${file}: combines credentialPath with direct fs mutation`);
      }
    }
    if (UNCONDITIONAL_FENCE_RE.test(storeSource)) {
      violations.push(`${storeFile}: unconditional allowIf(() => true) updateStore fence`);
    }
    expect(violations).toEqual([]);
  });

  it("rechecks an abort signal at the lock boundary and never commits after abort", async () => {
    const owner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
    try {
      await writeStore({ api_key: "hg_kept" }, path);
      const started = await storeGeneration(path);
      await fs.writeFile(
        `${path}.lock`,
        await localOwner(owner.pid!, "11111111-1111-4111-8111-111111111101"),
      );
      const stop = new AbortController();
      const pending = updateStore(started, async () => ({ api_key: "hg_aborted" }), path, {
        signal: stop.signal,
      });
      await new Promise((r) => setTimeout(r, 60));
      stop.abort(new Error("timed out"));
      await expect(pending).rejects.toThrow("timed out");
      expect((await readStore(path)).credentials.api_key).toBe("hg_kept");
    } finally {
      owner.kill();
    }
  });

  it("binds a corrupt store snapshot to the raw generation so a concurrent repair is never wiped", async () => {
    await fs.writeFile(path, "{corrupt", { mode: 0o600 });
    const snap = await readStoreSnapshotOrCorrupt(path);
    expect(snap.store).toBeNull();

    await writeStore({ oauth: { access_token: "repaired_at" } }, path);
    await expect(updateStore(snap.generation, async () => null, path)).rejects.toMatchObject({
      code: "LOGIN_CHANGED",
    });
    expect((await readStore(path)).credentials.oauth?.access_token).toBe("repaired_at");
  });

  it("returns absent when the file does not exist", async () => {
    const result = await readStore(path);
    expect(result).toEqual({ credentials: {}, source: "absent" });
  });

  it("round-trips api_key only", async () => {
    const creds: Credentials = { api_key: "hg_test_abc" };
    await writeStore(creds, path);
    const result = await readStore(path);
    expect(result.source).toBe("file_json");
    expect(result.credentials).toEqual(creds);
  });

  it("round-trips oauth tokens", async () => {
    const creds: Credentials = {
      oauth: {
        access_token: "at_123",
        refresh_token: "rt_456",
        expires_at: "2026-06-25T12:00:00.000Z",
        scope: "openid profile",
        token_type: "Bearer",
      },
    };
    await writeStore(creds, path);
    const result = await readStore(path);
    expect(result.credentials).toEqual(creds);
  });

  it("round-trips both api_key and oauth", async () => {
    const creds: Credentials = {
      api_key: "hg_test_abc",
      oauth: { access_token: "at_123" },
    };
    await writeStore(creds, path);
    const result = await readStore(path);
    expect(result.credentials.api_key).toBe("hg_test_abc");
    expect(result.credentials.oauth?.access_token).toBe("at_123");
  });

  it("reads legacy one-line plaintext format", async () => {
    await fs.writeFile(path, "hg_legacy_key\n", { mode: 0o600 });
    const result = await readStore(path);
    expect(result.source).toBe("file_legacy");
    expect(result.credentials.api_key).toBe("hg_legacy_key");
  });

  it("treats empty file as absent", async () => {
    await fs.writeFile(path, "", { mode: 0o600 });
    const result = await readStore(path);
    expect(result.source).toBe("absent");
  });

  it("throws ErrInvalidStore on garbage JSON", async () => {
    await fs.writeFile(path, "{not valid json", { mode: 0o600 });
    await expect(readStore(path)).rejects.toSatisfy((err) => isAuthError(err));
  });

  it("throws ErrInvalidStore on multi-line non-JSON content", async () => {
    await fs.writeFile(path, "not\na\nkey", { mode: 0o600 });
    await expect(readStore(path)).rejects.toSatisfy((err) => isAuthError(err));
  });

  it.skipIf(!IS_POSIX)("writes file 0600 and dir 0700", async () => {
    const nested = join(dir, "sub", "deeper");
    const p = join(nested, "credentials");
    await writeStore({ api_key: "hg_x" }, p);
    expect((await fs.stat(p)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(nested)).mode & 0o777).toBe(0o700);
  });

  it("preserves content across overwrites", async () => {
    await writeStore({ api_key: "first" }, path);
    await writeStore({ api_key: "second" }, path);
    if (IS_POSIX) {
      expect((await fs.stat(path)).mode & 0o777).toBe(0o600);
    }
    const result = await readStore(path);
    expect(result.credentials.api_key).toBe("second");
  });

  it("rejects empty-string api_key", async () => {
    await fs.writeFile(path, JSON.stringify({ api_key: "" }), { mode: 0o600 });
    await expect(readStore(path)).rejects.toSatisfy((err) => isAuthError(err));
  });

  it("rejects api_key with CR/LF (header-injection guard)", async () => {
    await fs.writeFile(path, JSON.stringify({ api_key: "hg_x\r\nX-Evil: foo" }), { mode: 0o600 });
    await expect(readStore(path)).rejects.toSatisfy((err) => isAuthError(err));
  });

  it("strips oauth fields containing CR/LF rather than crashing later", async () => {
    await fs.writeFile(
      path,
      JSON.stringify({
        oauth: {
          access_token: "good_at",
          refresh_token: "bad_rt\r\nX-Smuggle: 1",
        },
      }),
      { mode: 0o600 },
    );
    const result = await readStore(path);
    expect(result.credentials.oauth?.access_token).toBe("good_at");
    expect(result.credentials.oauth?.refresh_token).toBeUndefined();
  });

  it("rejects access_token containing CR/LF (header-injection guard)", async () => {
    await fs.writeFile(path, JSON.stringify({ oauth: { access_token: "at\r\nX-Evil: 1" } }), {
      mode: 0o600,
    });
    await expect(readStore(path)).rejects.toSatisfy((err) => isAuthError(err));
  });

  const FAKE_SK_V2_KEY = ["sk", "V2", "hgu", "0".repeat(11), "x".repeat(32)].join("_");

  it("accepts a legacy plaintext key of any HeyGen key format", async () => {
    // Real HeyGen keys come in multiple formats (`sk_V2_…`, `hg_…`,
    // partner keys, etc.). The CLI doesn't shape-check — the backend
    // does. Any single-line printable non-empty value is accepted as
    // a legacy key here; the next /v3/users/me call decides validity.
    await fs.writeFile(path, FAKE_SK_V2_KEY, {
      mode: 0o600,
    });
    const result = await readStore(path);
    expect(result.source).toBe("file_legacy");
    expect(result.credentials.api_key).toBe(FAKE_SK_V2_KEY);
  });

  it("still rejects plaintext that contains a space (not a credential shape)", async () => {
    await fs.writeFile(path, "hello world this is not a key", { mode: 0o600 });
    await expect(readStore(path)).rejects.toSatisfy((err) => isAuthError(err));
  });

  it("still rejects too-short plaintext", async () => {
    await fs.writeFile(path, "tiny", { mode: 0o600 });
    await expect(readStore(path)).rejects.toSatisfy((err) => isAuthError(err));
  });

  it("rejects oauth without access_token", async () => {
    await fs.writeFile(path, JSON.stringify({ oauth: { refresh_token: "rt" } }), {
      mode: 0o600,
    });
    await expect(readStore(path)).rejects.toSatisfy((err) => isAuthError(err));
  });

  it("exposes only the typed surface for known keys (unknown keys hidden from callers)", async () => {
    // The typed `credentials` view shows only the modelled keys —
    // unknown/foreign keys are captured in a hidden (symbol-keyed)
    // passthrough slot, not the enumerable surface, so callers can't
    // accidentally read them. Round-trip preservation is covered below.
    await fs.writeFile(path, JSON.stringify({ api_key: "hg_x", future_field: { stuff: 1 } }), {
      mode: 0o600,
    });
    const result = await readStore(path);
    expect(Object.keys(result.credentials)).toEqual(["api_key"]);
    expect(result.credentials.api_key).toBe("hg_x");
  });

  // --- Cross-CLI forward compatibility: unknown-field preservation. ---
  // The credentials file is SHARED with the Go `heygen` CLI. If this CLI
  // strips keys it doesn't model when it writes the file back, it
  // silently destroys the other CLI's data (and vice versa). The writer
  // MUST round-trip unknown fields untouched.

  it("preserves an unknown TOP-LEVEL key across a read → write round-trip", async () => {
    // Simulate a file another CLI version wrote with a future key.
    await fs.writeFile(
      path,
      JSON.stringify({ api_key: "hg_x", future_field: { nested: [1, 2], flag: true } }),
      { mode: 0o600 },
    );
    // Read it, then write back a typed update (here: just the api_key it
    // surfaced). The unknown key must survive.
    const { credentials } = await readStore(path);
    await writeStore(credentials, path);

    const onDisk = JSON.parse(await fs.readFile(path, "utf8"));
    expect(onDisk.api_key).toBe("hg_x");
    expect(onDisk.future_field).toEqual({ nested: [1, 2], flag: true });
  });

  it("preserves the heygen-cli `user` block when this CLI rewrites only the credential", async () => {
    // The exact cross-CLI data-loss scenario: heygen-cli wrote a `user`
    // block; hyperframes-cli updates the api_key and must not drop it.
    await fs.writeFile(
      path,
      JSON.stringify({
        api_key: "hg_old",
        user: { email: "jane@example.com", first_name: "Jane", last_name: "Doe", username: "jdoe" },
      }),
      { mode: 0o600 },
    );
    const { credentials } = await readStore(path);
    credentials.api_key = "hg_new";
    await writeStore(credentials, path);

    const onDisk = JSON.parse(await fs.readFile(path, "utf8"));
    expect(onDisk.api_key).toBe("hg_new");
    expect(onDisk.user).toEqual({
      email: "jane@example.com",
      first_name: "Jane",
      last_name: "Doe",
      username: "jdoe",
    });
  });

  it("preserves an unknown key INSIDE the oauth sub-object", async () => {
    await fs.writeFile(
      path,
      JSON.stringify({
        oauth: { access_token: "at_1", id_token: "future_id_token_value" },
      }),
      { mode: 0o600 },
    );
    const { credentials } = await readStore(path);
    await writeStore(credentials, path);

    const onDisk = JSON.parse(await fs.readFile(path, "utf8"));
    expect(onDisk.oauth.access_token).toBe("at_1");
    expect(onDisk.oauth.id_token).toBe("future_id_token_value");
  });

  it("preserves an unknown key INSIDE the user sub-object", async () => {
    await fs.writeFile(
      path,
      JSON.stringify({
        api_key: "hg_x",
        user: { email: "u@example.com", avatar_url: "https://cdn/x.png" },
      }),
      { mode: 0o600 },
    );
    const { credentials } = await readStore(path);
    await writeStore(credentials, path);

    const onDisk = JSON.parse(await fs.readFile(path, "utf8"));
    expect(onDisk.user.email).toBe("u@example.com");
    expect(onDisk.user.avatar_url).toBe("https://cdn/x.png");
  });

  it("round-trips the user block (schema + omitempty: empty fields are not written)", async () => {
    const creds: Credentials = {
      api_key: "hg_x",
      user: { email: "u@example.com", username: "u" },
    };
    await writeStore(creds, path);
    const result = await readStore(path);
    expect(result.credentials.user).toEqual({ email: "u@example.com", username: "u" });

    // omitempty: only the populated fields appear on disk — no empty
    // first_name / last_name strings littering the file.
    const onDisk = JSON.parse(await fs.readFile(path, "utf8"));
    expect(onDisk.user).toEqual({ email: "u@example.com", username: "u" });
    expect(Object.keys(onDisk.user)).toEqual(["email", "username"]);
  });

  it('omits an all-empty user block entirely (no `"user": {}` litter)', async () => {
    await writeStore({ api_key: "hg_x", user: {} }, path);
    const onDisk = JSON.parse(await fs.readFile(path, "utf8"));
    expect(onDisk.user).toBeUndefined();
    expect(onDisk.api_key).toBe("hg_x");
  });

  it("backwards-compat: a legacy file WITHOUT a user block parses with user undefined", async () => {
    await fs.writeFile(path, JSON.stringify({ api_key: "hg_legacy" }), { mode: 0o600 });
    const result = await readStore(path);
    expect(result.source).toBe("file_json");
    expect(result.credentials.api_key).toBe("hg_legacy");
    expect(result.credentials.user).toBeUndefined();
  });

  it("ignores a malformed user sub-field rather than rejecting the whole file", async () => {
    // The user block is additive metadata — a junk sub-field must never
    // block resolving a perfectly good api_key. Non-string fields are
    // dropped; the credential survives.
    await fs.writeFile(
      path,
      JSON.stringify({ api_key: "hg_x", user: { email: "u@example.com", first_name: 12345 } }),
      { mode: 0o600 },
    );
    const result = await readStore(path);
    expect(result.credentials.api_key).toBe("hg_x");
    expect(result.credentials.user).toEqual({ email: "u@example.com" });
  });

  it("deleteStore is idempotent and leaves no credentials on disk", async () => {
    await writeStore({ api_key: "hg_x" }, path);
    await deleteStore(path);
    await deleteStore(path);
    expect(await readStore(path)).toEqual({ credentials: {}, source: "absent" });
    const onDisk = JSON.parse(await fs.readFile(path, "utf8")) as Record<string, unknown>;
    expect(Object.keys(onDisk)).toEqual(["generation"]);
  });

  it("clearOAuth removes only the oauth field", async () => {
    await writeStore({ api_key: "hg_keep", oauth: { access_token: "drop_me" } }, path);
    await clearOAuth(path);
    const result = await readStore(path);
    expect(result.credentials.oauth).toBeUndefined();
    expect(result.credentials.api_key).toBe("hg_keep");
  });

  it("clearOAuth leaves only a credential-free tombstone when no api_key remains", async () => {
    await writeStore({ oauth: { access_token: "only" } }, path);
    const before = await storeGeneration(path);
    await clearOAuth(path);
    expect(await readStore(path)).toEqual({ credentials: {}, source: "absent" });
    expect(await storeGeneration(path)).not.toBe(before);
    const onDisk = JSON.parse(await fs.readFile(path, "utf8")) as Record<string, unknown>;
    expect(Object.keys(onDisk)).toEqual(["generation"]);
  });

  it("clearOAuth keeps the user block (and unknown keys) when an api_key survives", async () => {
    await fs.writeFile(
      path,
      JSON.stringify({
        api_key: "hg_keep",
        oauth: { access_token: "drop_me" },
        user: { email: "u@example.com" },
        future_field: 1,
      }),
      { mode: 0o600 },
    );
    await clearOAuth(path);
    const onDisk = JSON.parse(await fs.readFile(path, "utf8"));
    expect(onDisk.oauth).toBeUndefined();
    expect(onDisk.api_key).toBe("hg_keep");
    expect(onDisk.user).toEqual({ email: "u@example.com" });
    expect(onDisk.future_field).toBe(1);
  });

  it("clearOAuth writes an absent tombstone with a new logout epoch when file is absent", async () => {
    const before = await storeGeneration(path);
    await clearOAuth(path);
    expect(await readStore(path)).toEqual({ credentials: {}, source: "absent" });
    expect(logoutEpochOf(await storeGeneration(path))).not.toBe(logoutEpochOf(before));
  });

  // --- Destructive paths must not clobber preserved unknown data. ---
  // When clearing the only known credential would otherwise delete the
  // file, a surviving unknown/foreign top-level key (a future credential
  // another CLI owns) must keep the file alive — deleting would clobber
  // exactly the cross-CLI data this machinery exists to preserve.

  it("clearOAuth keeps the file (writing the unknown bag) when no api_key but a foreign top-level key survives", async () => {
    await fs.writeFile(
      path,
      JSON.stringify({
        oauth: { access_token: "drop_me" },
        future_credential: { token: "owned_by_other_cli" },
      }),
      { mode: 0o600 },
    );
    await clearOAuth(path);
    // File must still exist and carry the foreign key.
    const onDisk = JSON.parse(await fs.readFile(path, "utf8"));
    expect(onDisk.oauth).toBeUndefined();
    expect(onDisk.future_credential).toEqual({ token: "owned_by_other_cli" });
  });

  it("clearOAuth keeps the file when no api_key but a foreign key survives inside the user block", async () => {
    // The user block has no known friendly fields, only a foreign sub-key
    // — the block itself survives the oauth clear, so its unknown data
    // must too.
    await fs.writeFile(
      path,
      JSON.stringify({
        oauth: { access_token: "drop_me" },
        user: { external_org_id: "org_123" },
      }),
      { mode: 0o600 },
    );
    await clearOAuth(path);
    const onDisk = JSON.parse(await fs.readFile(path, "utf8"));
    expect(onDisk.oauth).toBeUndefined();
    expect(onDisk.user).toEqual({ external_org_id: "org_123" });
  });

  it("clearOAuth clears credentials when only a known (empty-after-clear) surface remains", async () => {
    await writeStore({ oauth: { access_token: "only" } }, path);
    await clearOAuth(path);
    expect(await readStore(path)).toEqual({ credentials: {}, source: "absent" });
    const onDisk = JSON.parse(await fs.readFile(path, "utf8")) as Record<string, unknown>;
    expect(onDisk["oauth"]).toBeUndefined();
    expect(onDisk["api_key"]).toBeUndefined();
    expect(onDisk["user"]).toBeUndefined();
  });

  describe("hasPreservedUnknownData", () => {
    it("false for an empty record", () => {
      expect(hasPreservedUnknownData({})).toBe(false);
    });

    it("false for a record with only known fields", () => {
      expect(
        hasPreservedUnknownData({
          api_key: "hg_x",
          oauth: { access_token: "at" },
          user: { email: "u@example.com" },
        }),
      ).toBe(false);
    });

    it("true when a top-level unknown key was captured at read time", async () => {
      await fs.writeFile(path, JSON.stringify({ api_key: "hg_x", future_field: 1 }), {
        mode: 0o600,
      });
      const { credentials } = await readStore(path);
      expect(hasPreservedUnknownData(credentials)).toBe(true);
    });

    it("true when an unknown key was captured inside the oauth sub-object", async () => {
      await fs.writeFile(
        path,
        JSON.stringify({ oauth: { access_token: "at", id_token: "future" } }),
        { mode: 0o600 },
      );
      const { credentials } = await readStore(path);
      expect(hasPreservedUnknownData(credentials)).toBe(true);
    });

    it("true when an unknown key was captured inside the user sub-object", async () => {
      await fs.writeFile(
        path,
        JSON.stringify({ api_key: "hg_x", user: { email: "u@example.com", avatar_url: "x" } }),
        { mode: 0o600 },
      );
      const { credentials } = await readStore(path);
      expect(hasPreservedUnknownData(credentials)).toBe(true);
    });
  });
});
