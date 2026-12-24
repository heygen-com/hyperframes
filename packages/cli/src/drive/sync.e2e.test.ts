import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DriveApi } from "./api.js";
import type { DriveContext } from "./context.js";
import { pullProject } from "./pullProject.js";
import { pushProject } from "./pushProject.js";
import { createBindingStore } from "./sync/binding.js";
import {
  ApiError,
  FolderError,
  InterruptedError,
  LeaseHeldError,
  RemoteChangedError,
} from "./sync/errors.js";
import { createFakeDropbox, type FakeDropbox } from "./sync/fakeDropbox.fixture.js";
import type { Clock, LeaseAnswer } from "./sync/types.js";

const ROOT = "/Team/Project";

describe("drive pull and push against fakes", () => {
  let tmp: string;
  let fake: FakeDropbox;
  let ctx: DriveContext;
  let leaseCalls: string[];
  let leaseAnswer: LeaseAnswer;
  let mintLog: string[];

  beforeEach(() => {
    tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "hf-drive-e2e-")));
    fake = createFakeDropbox(ROOT);
    leaseCalls = [];
    mintLog = [];
    leaseAnswer = { kind: "acquired", leaseId: "L1", ttlS: 60, renewed: false };
    const api: DriveApi = {
      async mint(access, cliRunId) {
        mintLog.push(`${access}:${cliRunId ?? ""}`);
        return { access_token: "tok", project_root: ROOT, space_id: "sp1" };
      },
      lease: () => ({
        acquire: async () => {
          leaseCalls.push("acquire");
          return leaseAnswer;
        },
        release: async () => void leaseCalls.push("release"),
      }),
    };
    const clock: Clock = {
      now: () => Date.now(),
      every: () => () => undefined,
      after: () => () => undefined,
    };
    ctx = {
      backend: "https://api.example.test",
      account: "tester",
      store: createBindingStore(join(tmp, "state")),
      apiFor: () => api,
      fetchImpl: fake.fetch,
      wait: async () => undefined,
      clock,
      now: () => new Date(2026, 11, 24, 10, 0, 0),
    };
    fake.put(`${ROOT}/scene.html`, "<h1>hi</h1>");
    fake.put(`${ROOT}/assets/logo.txt`, "logo");
    fake.put(`${ROOT}/notes/a.md`, "a");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const dir = (): string => join(tmp, "proj");
  const pull = (force = false) => pullProject(ctx, { projectId: "p1", dir: dir(), force });
  const push = (extra: { force?: boolean; dryRun?: boolean } = {}) =>
    pushProject(ctx, { dir: dir(), force: false, dryRun: false, ...extra });
  const write = (rel: string, text: string): void => {
    mkdirSync(join(dir(), rel, ".."), { recursive: true });
    writeFileSync(join(dir(), rel), text);
  };

  it("pulls into a new folder, marks it and binds it", async () => {
    const summary = await pull();
    expect(summary.downloaded.sort()).toEqual(["assets/logo.txt", "notes/a.md", "scene.html"]);
    expect(readFileSync(join(dir(), "scene.html"), "utf8")).toBe("<h1>hi</h1>");
    const mark = JSON.parse(readFileSync(join(dir(), ".hyperframes/drive.json"), "utf8"));
    const binding = await ctx.store.get(realpathSync.native(dir()));
    expect(mark.project_id).toBe("p1");
    expect(binding).toMatchObject({
      space_id: "sp1",
      project_id: "p1",
      folder_id: "sf_1",
      nonce: mark.nonce,
    });
    expect(readdirSync(dir()).filter((name) => name.endsWith(".part"))).toEqual([]);
  });

  it("pushes edits and new files, then reports nothing to do", async () => {
    await pull();
    write("scene.html", "<h1>changed</h1>");
    write("new/b.txt", "b");
    const summary = await push();
    expect(summary.uploaded?.sort()).toEqual(["new/b.txt", "scene.html"]);
    expect(fake.text(`${ROOT}/scene.html`)).toBe("<h1>changed</h1>");
    expect(fake.text(`${ROOT}/new/b.txt`)).toBe("b");
    expect(leaseCalls).toEqual(["acquire", "release"]);
    expect(mintLog.some((entry) => /^edit:[\w-]{8,}$/.test(entry))).toBe(true);
    leaseCalls.length = 0;
    const again = await push();
    expect(again.plan.upload).toEqual([]);
    expect(leaseCalls).toEqual([]);
  });

  it("a dry run lists changes and takes no lease", async () => {
    await pull();
    write("scene.html", "x");
    const summary = await push({ dryRun: true });
    expect(summary.plan.upload).toEqual(["scene.html"]);
    expect(leaseCalls).toEqual([]);
    expect(fake.text(`${ROOT}/scene.html`)).toBe("<h1>hi</h1>");
  });

  it("refuses to push when files changed remotely, and uploads nothing", async () => {
    await pull();
    write("scene.html", "mine");
    write("fresh.txt", "fresh");
    fake.put(`${ROOT}/scene.html`, "theirs");
    await expect(push()).rejects.toBeInstanceOf(RemoteChangedError);
    expect(fake.text(`${ROOT}/scene.html`)).toBe("theirs");
    expect(fake.text(`${ROOT}/fresh.txt`)).toBeUndefined();
    expect(leaseCalls).toEqual([]);
  });

  it("--force overwrites remote changes but still takes the lock", async () => {
    await pull();
    write("scene.html", "mine");
    fake.put(`${ROOT}/scene.html`, "theirs");
    await push({ force: true });
    expect(fake.text(`${ROOT}/scene.html`)).toBe("mine");
    expect(leaseCalls).toEqual(["acquire", "release"]);
  });

  it("--force still uploads nothing when the project is busy", async () => {
    await pull();
    write("scene.html", "mine");
    leaseAnswer = { kind: "held", holder: { name: "Sam", client_type: "desktop" } };
    await expect(push({ force: true })).rejects.toBeInstanceOf(LeaseHeldError);
    expect(fake.text(`${ROOT}/scene.html`)).toBe("<h1>hi</h1>");
    expect(fake.calls.filter((call) => call.startsWith("files/upload"))).toEqual([]);
  });

  it("deletes remotely only with --force", async () => {
    await pull();
    rmSync(join(dir(), "notes/a.md"));
    write("scene.html", "edit");
    const plain = await push();
    expect(plain.skippedDeletes).toEqual(["notes/a.md"]);
    expect(fake.text(`${ROOT}/notes/a.md`)).toBe("a");
    const forced = await push({ force: true });
    expect(forced.deleted).toEqual(["notes/a.md"]);
    expect(fake.text(`${ROOT}/notes/a.md`)).toBeUndefined();
  });

  it("never pushes from a folder that looks replaced", async () => {
    await pull();
    for (const name of ["scene.html", "assets", "notes"]) {
      rmSync(join(dir(), name), { recursive: true });
    }
    await expect(push()).rejects.toBeInstanceOf(FolderError);
    expect(leaseCalls).toEqual([]);
  });

  it("stops uploading when the lock is lost", async () => {
    await pull();
    write("a1.txt", "1");
    write("a2.txt", "2");
    write("a3.txt", "3");
    const controller = new AbortController();
    fake.hooks.beforeCall = (route) => {
      if (route.startsWith("files/upload")) controller.abort();
      return undefined;
    };
    const summary = await pushProject(ctx, {
      dir: dir(),
      force: false,
      dryRun: false,
      signal: controller.signal,
    });
    expect(summary.uploaded).toHaveLength(1);
    expect(summary.lostLock).toBe(true);
    expect(summary.total).toBe(3);
    expect(leaseCalls).toEqual(["acquire", "release"]);
  });

  it("stops and reports a conflict that appears mid-upload", async () => {
    await pull();
    write("scene.html", "mine");
    write("zz.txt", "z");
    fake.hooks.beforeCall = (route) => {
      if (route === "files/upload") fake.put(`${ROOT}/zz.txt`, "raced");
      return undefined;
    };
    const summary = await push();
    expect(summary.failed).toMatchObject({ path: "zz.txt", conflict: true });
    expect(summary.uploaded).toEqual(["scene.html"]);
    const index = await ctx.store.readIndex(realpathSync.native(dir()));
    expect(index.files["scene.html"]).toBeDefined();
    expect(index.files["zz.txt"]).toBeUndefined();
  });

  it("keeps locally edited files on pull and writes a conflict copy", async () => {
    await pull();
    write("scene.html", "local edit");
    fake.put(`${ROOT}/scene.html`, "remote edit");
    const summary = await pull();
    expect(summary.conflicts).toEqual([
      { path: "scene.html", copy: "scene (conflict 2026-12-24 100000).html" },
    ]);
    expect(readFileSync(join(dir(), "scene.html"), "utf8")).toBe("local edit");
    expect(readFileSync(join(dir(), "scene (conflict 2026-12-24 100000).html"), "utf8")).toBe(
      "remote edit",
    );
  });

  it("keeps a local edit made while its download runs and saves the remote as a copy", async () => {
    await pull();
    fake.put(`${ROOT}/scene.html`, "remote edit");
    fake.hooks.beforeCall = (route) => {
      if (route === "files/download") write("scene.html", "edited during the pull");
      return undefined;
    };
    const summary = await pull();
    fake.hooks.beforeCall = undefined;
    const copy = "scene (conflict 2026-12-24 100000).html";
    expect(summary.conflicts).toEqual([{ path: "scene.html", copy }]);
    expect(summary.downloaded).toEqual([]);
    expect(readFileSync(join(dir(), "scene.html"), "utf8")).toBe("edited during the pull");
    expect(readFileSync(join(dir(), copy), "utf8")).toBe("remote edit");
    const pushed = await push();
    expect(pushed.uploaded).toEqual(["scene.html"]);
    expect(fake.text(`${ROOT}/scene.html`)).toBe("edited during the pull");
  });

  it("keeps a file created locally while its download runs", async () => {
    await pull();
    fake.put(`${ROOT}/fresh.txt`, "remote fresh");
    fake.hooks.beforeCall = (route) => {
      if (route === "files/download") write("fresh.txt", "made locally");
      return undefined;
    };
    const summary = await pull();
    const copy = "fresh (conflict 2026-12-24 100000).txt";
    expect(summary.conflicts).toEqual([{ path: "fresh.txt", copy }]);
    expect(summary.downloaded).toEqual([]);
    expect(readFileSync(join(dir(), "fresh.txt"), "utf8")).toBe("made locally");
    expect(readFileSync(join(dir(), copy), "utf8")).toBe("remote fresh");
  });

  it("pull --force keeps a remote-removed file edited while the pull runs", async () => {
    await pull();
    fake.put(`${ROOT}/scene.html`, "newer");
    fake.files.delete(`${ROOT}/notes/a.md`.toLowerCase());
    fake.files.delete(`${ROOT}/assets/logo.txt`.toLowerCase());
    fake.hooks.beforeCall = (route) => {
      if (route === "files/download") write("notes/a.md", "edited during the pull");
      return undefined;
    };
    const summary = await pull(true);
    expect(summary.downloaded).toEqual(["scene.html"]);
    expect(summary.keptLocal).toEqual(["notes/a.md"]);
    expect(summary.removed).toEqual(["assets/logo.txt"]);
    expect(readFileSync(join(dir(), "notes/a.md"), "utf8")).toBe("edited during the pull");
    expect(existsSync(join(dir(), "assets/logo.txt"))).toBe(false);
    const index = await ctx.store.readIndex(realpathSync.native(dir()));
    expect(index.files["notes/a.md"]).toBeUndefined();
    expect(index.files["assets/logo.txt"]).toBeUndefined();
  });

  it("still downloads a file that stays untouched during the pull", async () => {
    await pull();
    fake.put(`${ROOT}/scene.html`, "newer");
    fake.hooks.beforeCall = (route) => {
      if (route === "files/download") write("unrelated.txt", "x");
      return undefined;
    };
    const summary = await pull();
    expect(summary.downloaded).toEqual(["scene.html"]);
    expect(summary.conflicts).toEqual([]);
    expect(readFileSync(join(dir(), "scene.html"), "utf8")).toBe("newer");
  });

  it("lets a resolved conflict be pushed without --force", async () => {
    await pull();
    write("scene.html", "local edit");
    fake.put(`${ROOT}/scene.html`, "remote edit");
    write("other.txt", "unrelated");
    fake.put(`${ROOT}/notes/a.md`, "remote a");
    const first = await pull();
    expect(first.conflicts).toHaveLength(1);
    write("scene.html", "merged");
    const summary = await push();
    expect(summary.uploaded?.sort()).toEqual(["other.txt", "scene.html"]);
    expect(fake.text(`${ROOT}/scene.html`)).toBe("merged");
    expect((await pull()).conflicts).toEqual([]);
    fake.put(`${ROOT}/scene.html`, "edited again remotely");
    write("scene.html", "merged and changed");
    await expect(push()).rejects.toBeInstanceOf(RemoteChangedError);
  });

  it("stops before the lock when interrupted while listing the remote", async () => {
    await pull();
    write("scene.html", "edit");
    const controller = new AbortController();
    fake.hooks.beforeCall = (route) => {
      if (route === "files/list_folder") controller.abort(new InterruptedError());
      return undefined;
    };
    await expect(
      pushProject(ctx, { dir: dir(), force: false, dryRun: true, signal: controller.signal }),
    ).rejects.toBeInstanceOf(InterruptedError);
    expect(leaseCalls).toEqual([]);
  });

  it("stops hashing when already interrupted", async () => {
    await pull();
    const controller = new AbortController();
    controller.abort(new InterruptedError());
    await expect(
      pushProject(ctx, { dir: dir(), force: false, dryRun: true, signal: controller.signal }),
    ).rejects.toBeInstanceOf(InterruptedError);
    expect(fake.calls.filter((call) => call.startsWith("files/list"))).toHaveLength(2);
  });

  it("pull --force takes the remote copy", async () => {
    await pull();
    write("scene.html", "local edit");
    fake.put(`${ROOT}/scene.html`, "remote edit");
    const summary = await pull(true);
    expect(summary.conflicts).toEqual([]);
    expect(readFileSync(join(dir(), "scene.html"), "utf8")).toBe("remote edit");
  });

  it("pulls remote changes into untouched files and keeps remote-removed ones unless forced", async () => {
    await pull();
    fake.put(`${ROOT}/scene.html`, "newer");
    fake.files.delete(`${ROOT}/notes/a.md`.toLowerCase());
    const first = await pull();
    expect(first.downloaded).toEqual(["scene.html"]);
    expect(first.keptLocal).toEqual(["notes/a.md"]);
    expect(existsSync(join(dir(), "notes/a.md"))).toBe(true);
    const forced = await pull(true);
    expect(forced.removed).toEqual(["notes/a.md"]);
    expect(existsSync(join(dir(), "notes/a.md"))).toBe(false);
  });

  it("does not push ignored files or symlinks", async () => {
    await pull();
    write(".env", "SECRET=1");
    write("node_modules/p/i.js", "x");
    write("old (conflict 2026-12-24 100000).html", "x");
    symlinkSync(join(tmp, "state"), join(dir(), "linked"));
    const summary = await push({ dryRun: true });
    expect(summary.plan.upload).toEqual([]);
  });

  it("refuses a folder linked to a different project", async () => {
    await pull();
    await expect(
      pullProject(ctx, { projectId: "other", dir: dir(), force: false }),
    ).rejects.toThrow("This folder is linked to a different project.");
  });

  it("refuses a non-empty folder that is not linked", async () => {
    write("stray.txt", "x");
    await expect(pull()).rejects.toBeInstanceOf(FolderError);
  });

  it("reads the desktop app's mark and never writes it", async () => {
    mkdirSync(join(dir(), ".hyperframes"), { recursive: true });
    const markFile = join(dir(), ".hyperframes", ["agent", "fs.json"].join(""));
    const original = JSON.stringify({ project_id: "p1", nonce: "n-from-desktop" });
    writeFileSync(markFile, original);
    await pull();
    expect(readFileSync(markFile, "utf8")).toBe(original);
    expect(existsSync(join(dir(), ".hyperframes/drive.json"))).toBe(false);
    expect((await ctx.store.get(realpathSync.native(dir())))?.nonce).toBe("n-from-desktop");
    writeFileSync(markFile, JSON.stringify({ project_id: "other", nonce: "n" }));
    await expect(pull()).rejects.toThrow("linked to a different project");
  });

  it("will not write through a symlinked parent", async () => {
    await pull();
    rmSync(join(dir(), "assets"), { recursive: true });
    mkdirSync(join(tmp, "outside"));
    symlinkSync(join(tmp, "outside"), join(dir(), "assets"));
    fake.put(`${ROOT}/assets/logo.txt`, "changed");
    const summary = await pull();
    expect(summary.failed?.message).toMatch(/outside the project folder/);
    expect(readdirSync(join(tmp, "outside"))).toEqual([]);
  });

  it("surfaces the server's refusals", async () => {
    ctx = {
      ...ctx,
      apiFor: () => ({
        mint: async () => {
          throw new ApiError(404, "not_enabled", "");
        },
        lease: () => {
          throw new Error("unused");
        },
      }),
    };
    await expect(pull()).rejects.toBeInstanceOf(ApiError);
  });

  it("reuses a stored hash for an unchanged file", async () => {
    await pull();
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(dir(), "scene.html"), old, old);
    await push({ dryRun: true });
    const first = await ctx.store.readIndex(realpathSync.native(dir()));
    expect(first.files["scene.html"]?.hash).toBeTruthy();
  });
});
