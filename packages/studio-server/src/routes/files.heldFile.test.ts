import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: vi.fn(actual.renameSync),
    readFileSync: vi.fn(actual.readFileSync),
  };
});

import * as fs from "node:fs";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerFileRoutes } from "./files";
import { fileContentVersion } from "../helpers/fileVersion";
import type { StudioApiAdapter } from "../types";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture(name: string, onError?: (error: Error) => void) {
  const project = mkdtempSync(join(tmpdir(), "hf-held-file-"));
  mkdirSync(join(project, "sub"));
  const file = join(project, name);
  writeFileSync(file, "<div></div>");
  cleanups.push(() => rmSync(project, { recursive: true, force: true }));
  const adapter: StudioApiAdapter = {
    listProjects: () => [],
    resolveProject: async (id) => ({ id, dir: project }),
    bundle: async () => null,
    lint: async () => ({ findings: [] }),
    runtimeUrl: "/api/runtime.js",
    rendersDir: () => join(project, "renders"),
    startRender: () => ({ id: "job", status: "rendering", progress: 0, outputPath: "out.mp4" }),
  };
  const app = new Hono();
  if (onError)
    app.onError((error, c) => {
      onError(error);
      return c.json({ error: "failed" }, 500);
    });
  registerFileRoutes(app, adapter);
  const get = (query = "") => app.request(`http://localhost/projects/demo/files/${name}${query}`);
  const put = () =>
    app.request(`http://localhost/projects/demo/files/${name}`, {
      method: "PUT",
      headers: { "If-Match": '"any"' },
      body: "<div>edited</div>",
    });
  const remove = (id: string) =>
    app.request(`http://localhost/projects/demo/file-mutations/remove-elements/${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targets: [{ id }] }),
    });
  const patch = (color: string) =>
    app.request(`http://localhost/projects/demo/file-mutations/patch-element/${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        target: { id: "title" },
        operations: [{ type: "inline-style", property: "color", value: color }],
      }),
    });
  const cutFiles = (versions: Record<string, string>) =>
    app.request("http://localhost/projects/demo/file-mutations/split-batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        transactionToken: "cut",
        files: Object.entries(versions).map(([path, expectedVersion]) => ({
          path,
          expectedVersion,
          targets: [{ target: { id: "a" }, splitTime: 2, elementStart: 0, elementDuration: 4 }],
        })),
      }),
    });
  const cut = (version: string) => cutFiles({ [name]: version });
  const cutOne = () =>
    app.request(`http://localhost/projects/demo/file-mutations/split-element/${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: { id: "a" }, splitTime: 2, newId: "a-2" }),
    });
  return { project, file, adapter, app, get, put, remove, patch, cut, cutFiles, cutOne };
}

const answered = async (response: Response) => ({
  status: response.status,
  why: ((await response.json()) as { why?: string }).why,
});

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a file the process may not open",
  () => {
    // fails without the fix: the read answered 404 "not found" and the save threw a 500, whatever the cause.
    it("answers a read 403 permission, not 404, and a save 403 permission, not 500", async () => {
      const { file, get, put } = fixture("locked.html");
      chmodSync(file, 0o000);
      expect(await answered(await get())).toEqual({ status: 403, why: "permission" });
      expect(await answered(await put())).toEqual({ status: 403, why: "permission" });
    });

    // fails without the fix: the edit replaced the read-only file (a rename ignores its mode) and answered 200.
    it("leaves a read-only file as it is when an element is removed, and answers 403", async () => {
      const { file, remove } = fixture("readonly.html");
      writeFileSync(file, '<div id="keep">kept</div><p id="gone">tag</p>');
      chmodSync(file, 0o444);
      cleanups.push(() => chmodSync(file, 0o644));
      expect(await answered(await remove("gone"))).toEqual({ status: 403, why: "permission" });
      expect(readFileSync(file, "utf8")).toBe('<div id="keep">kept</div><p id="gone">tag</p>');
    });

    it("leaves a read-only file as it is when it is cut, and answers 403", async () => {
      const { file, cut } = fixture("readonly.html");
      const before = '<div id="a" data-start="0" data-duration="4">A</div>';
      writeFileSync(file, before);
      chmodSync(file, 0o444);
      cleanups.push(() => chmodSync(file, 0o644));
      const answer = await cut(fileContentVersion(before));
      expect([answer.status, await answer.json()]).toEqual([
        403,
        {
          error: "permission denied",
          why: "permission",
          outcome: "aborted-restored",
          conflicts: [],
          path: "readonly.html",
        },
      ]);
      expect(readFileSync(file, "utf8")).toBe(before);
    });

    it("answers a cut of one element in a file it may not open 403 permission, not 404", async () => {
      const { file, cutOne } = fixture("locked.html");
      chmodSync(file, 0o000);
      expect(await answered(await cutOne())).toEqual({ status: 403, why: "permission" });
    });

    it("answers a delete 403 permission when the backup folder refuses the copy", async () => {
      const { project, file, remove } = fixture("held.html");
      writeFileSync(file, '<div id="keep">kept</div><p id="gone">tag</p>');
      const backups = join(project, ".hyperframes", "backup");
      mkdirSync(backups, { recursive: true });
      chmodSync(backups, 0o555);
      cleanups.push(() => chmodSync(backups, 0o755));
      expect(await answered(await remove("gone"))).toEqual({ status: 403, why: "permission" });
      expect(readFileSync(file, "utf8")).toContain("tag");
    });

    it("answers a cut 403 permission when the backup folder refuses the copy", async () => {
      const { project, file, cut } = fixture("held.html");
      const before = '<div id="a" data-start="0" data-duration="4">A</div>';
      writeFileSync(file, before);
      const backups = join(project, ".hyperframes", "backup");
      mkdirSync(backups, { recursive: true });
      chmodSync(backups, 0o555);
      cleanups.push(() => chmodSync(backups, 0o755));
      expect(await answered(await cut(fileContentVersion(before)))).toEqual({
        status: 403,
        why: "permission",
      });
      expect(readFileSync(file, "utf8")).toBe(before);
    });

    it("answers a cut of a file it may not open 403 permission, not 404", async () => {
      const { file, cut } = fixture("locked.html");
      chmodSync(file, 0o000);
      expect(await answered(await cut('"any"'))).toEqual({ status: 403, why: "permission" });
    });

    it("does not answer an optional read of it as a blank file", async () => {
      const { file, get } = fixture("locked.html");
      chmodSync(file, 0o000);
      expect(await answered(await get("?optional=1"))).toEqual({ status: 403, why: "permission" });
    });
  },
);

/** Holds `file` open with no sharing, as an antivirus scan or a sync client does, until the cleanup runs. */
async function holdOpen(file: string) {
  const holder: ChildProcess = spawn("powershell", [
    "-NoProfile",
    "-Command",
    `$f=[IO.File]::Open('${file}','Open','ReadWrite','None'); 'held'; Start-Sleep 120`,
  ]);
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        holder.once("exit", () => resolve());
        holder.kill();
      }),
  );
  await new Promise((resolve) => holder.stdout?.once("data", resolve));
}

describe.runIf(process.platform === "win32")("a file another program holds open on Windows", () => {
  // fails without the fix: both answers were 404 "not found" (read) and 500 (save) for a file that exists.
  it("answers a read and a save 423 busy after waiting it out", async () => {
    const { file, get, put } = fixture("held.html");
    await holdOpen(file);
    expect(await answered(await get())).toEqual({ status: 423, why: "busy" });
    expect(await answered(await put())).toEqual({ status: 423, why: "busy" });
  }, 30_000);

  it("does not answer an optional read of it as a blank file", async () => {
    const { file, get } = fixture("held.html");
    await holdOpen(file);
    expect(await answered(await get("?optional=1"))).toEqual({ status: 423, why: "busy" });
  }, 30_000);

  it("answers a save of a read-only file 403 permission and still reads it", async () => {
    const { file, get, put } = fixture("readonly.html");
    spawnSync("attrib", ["+R", file]);
    cleanups.push(() => spawnSync("attrib", ["-R", file]));
    expect((await get()).status).toBe(200);
    expect(await answered(await put())).toEqual({ status: 403, why: "permission" });
  });
});

/** Windows refusing every replace of `file` for `ms`: EBUSY as a scanner's open handle does, or EPERM as a holder that
 * denies delete access does. */
function holdFor(file: string, ms: number, code: "EBUSY" | "EPERM" = "EBUSY") {
  const platform = process.platform;
  const realRenameSync = vi.mocked(fs.renameSync).getMockImplementation()!;
  let releaseAt = Date.now() + ms;
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  vi.mocked(fs.renameSync).mockImplementation((from, to) => {
    if (to === file && Date.now() < releaseAt) {
      throw Object.assign(new Error(`${code}: the file is held`), { code, path: from, dest: to });
    }
    return realRenameSync(from, to);
  });
  cleanups.push(() => {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    vi.mocked(fs.renameSync).mockImplementation(realRenameSync);
  });
  return () => (releaseAt = 0);
}

/** The most rename attempts onto `file` in one event-loop turn while `work` ran. A retry that blocks the process makes
 * every attempt in the same turn, however it sleeps; a busy machine only spaces the turns out. */
async function mostAttemptsInOneTurn(file: string, work: () => Promise<unknown>) {
  let turn = 0;
  let live = true;
  const spin = () => {
    turn++;
    if (live) setImmediate(spin);
  };
  setImmediate(spin);
  const attempts = new Map<number, number>();
  const held = vi.mocked(fs.renameSync).getMockImplementation()!;
  vi.mocked(fs.renameSync).mockImplementation((from, to) => {
    if (to === file) attempts.set(turn, (attempts.get(turn) ?? 0) + 1);
    return held(from, to);
  });
  try {
    await work();
    return Math.max(0, ...attempts.values());
  } finally {
    live = false;
    vi.mocked(fs.renameSync).mockImplementation(held);
  }
}

describe("an element edit while Windows briefly holds the file", () => {
  const edited = '<div id="keep">kept</div>';

  it.each([200, 3_000])(
    "still saves the edit when the hold clears after %i ms, and reports nothing",
    async (ms) => {
      const reported: unknown[] = [];
      const { file, remove } = fixture("held.html", (error) => reported.push(error));
      writeFileSync(file, `${edited}<p id="gone">tag</p>`);
      holdFor(file, ms);
      expect((await remove("gone")).status).toBe(200);
      expect(readFileSync(file, "utf8")).not.toContain("tag");
      expect(reported).toEqual([]);
    },
    10_000,
  );

  it("still saves a cut, whose route answers a failed write itself, when the hold clears", async () => {
    const { file, cut } = fixture("held.html");
    const before = '<div id="a" data-start="0" data-duration="4">A</div>';
    writeFileSync(file, before);
    holdFor(file, 200);
    expect((await cut(fileContentVersion(before))).status).toBe(200);
    expect(readFileSync(file, "utf8").match(/data-duration/g)).toHaveLength(2);
  }, 10_000);

  it("keeps a later edit to the project behind the held one, so the later edit stands", async () => {
    const { file, patch } = fixture("held.html");
    writeFileSync(file, '<h1 id="title">A</h1>');
    holdFor(file, 1_000);
    const order: string[] = [];
    const send = (color: string) =>
      patch(color).then((response) => {
        order.push(color);
        return response.status;
      });
    const first = send("red");
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    const second = send("blue");
    expect([await first, await second]).toEqual([200, 200]);
    expect(order).toEqual(["red", "blue"]);
    expect(readFileSync(file, "utf8")).toContain("color: blue");
  }, 10_000);

  // fails without the fix: the save slept the thread between retries (Atomics.wait), so the app froze for the hold.
  it("keeps the app answering while it waits: it never sleeps the thread", async () => {
    const { file, remove } = fixture("held.html");
    writeFileSync(file, `${edited}<p id="gone">tag</p>`);
    holdFor(file, 1_500);
    const sleeps = vi.spyOn(Atomics, "wait");
    cleanups.push(() => sleeps.mockRestore());
    let answer: Response | undefined;
    const most = await mostAttemptsInOneTurn(file, async () => (answer = await remove("gone")));
    expect(sleeps).not.toHaveBeenCalled();
    expect(most, "a retry that blocks the process another way").toBe(1);
    expect(answer?.status).toBe(200);
  }, 10_000);

  it("answers 423 busy once the hold outlasts the wait, reports it once, and leaves the file as it was", async () => {
    const reported: string[] = [];
    const { file, remove } = fixture("held.html", (error) =>
      reported.push(String((error as NodeJS.ErrnoException).code)),
    );
    writeFileSync(file, `${edited}<p id="gone">tag</p>`);
    holdFor(file, 60_000);
    expect(await answered(await remove("gone"))).toEqual({ status: 423, why: "busy" });
    expect(readFileSync(file, "utf8")).toBe(`${edited}<p id="gone">tag</p>`);
    expect(reported).toEqual(["EBUSY"]);
  }, 15_000);

  it("answers a cut 423 busy once the hold outlasts the wait, and leaves the file as it was", async () => {
    const { file, cut } = fixture("held.html");
    const before = '<div id="a" data-start="0" data-duration="4">A</div>';
    writeFileSync(file, before);
    holdFor(file, 60_000);
    expect(await answered(await cut(fileContentVersion(before)))).toEqual({
      status: 423,
      why: "busy",
    });
    expect(readFileSync(file, "utf8")).toBe(before);
  }, 15_000);

  // fails without the fix: the give-up after only EPERM holds was worded as a read-only file (403 permission).
  it("answers 423 busy when the hold that outlasts the wait refuses with EPERM", async () => {
    const { file, remove } = fixture("held.html");
    writeFileSync(file, `${edited}<p id="gone">tag</p>`);
    holdFor(file, 60_000, "EPERM");
    expect(await answered(await remove("gone"))).toEqual({ status: 423, why: "busy" });
    expect(readFileSync(file, "utf8")).toBe(`${edited}<p id="gone">tag</p>`);
  }, 15_000);

  it.skipIf(process.getuid?.() === 0)(
    "answers 403 permission when a held file turns read-only during the wait",
    async () => {
      const { file, remove } = fixture("held.html");
      writeFileSync(file, `${edited}<p id="gone">tag</p>`);
      holdFor(file, 60_000, "EPERM");
      const held = vi.mocked(fs.renameSync).getMockImplementation()!;
      vi.mocked(fs.renameSync).mockImplementation((from, to) => {
        if (to === file) chmodSync(file, 0o444);
        return held(from, to);
      });
      cleanups.push(() => chmodSync(file, 0o644));
      expect(await answered(await remove("gone"))).toEqual({ status: 403, why: "permission" });
    },
    15_000,
  );

  it.skipIf(process.getuid?.() === 0)(
    "refuses a read-only file at once, without waiting",
    async () => {
      const { file, remove } = fixture("readonly.html");
      writeFileSync(file, `${edited}<p id="gone">tag</p>`);
      chmodSync(file, 0o444);
      cleanups.push(() => chmodSync(file, 0o644));
      holdFor(file, 0);
      const started = performance.now();
      expect((await remove("gone")).status).toBe(403);
      expect(performance.now() - started).toBeLessThan(500);
    },
  );
});

describe("a move while Windows holds a file that names the moved one", () => {
  const page = '<img src="sub/a.png">';
  const setUp = () => {
    const { project, file, adapter, app } = fixture("held.html");
    writeFileSync(file, page);
    writeFileSync(join(project, "sub", "a.png"), "a");
    writeFileSync(join(project, "z.html"), page);
    const move = (from = "sub/a.png", to = "sub/b.png") =>
      app.request(`http://localhost/projects/demo/files/${from}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ newPath: to }),
      });
    /** Once the first move has met the hold. */
    const refused = () =>
      vi.waitFor(() =>
        expect(vi.mocked(fs.renameSync).mock.calls.some(([, to]) => to === file)).toBe(true),
      );
    vi.mocked(fs.renameSync).mockClear();
    return { project, file, adapter, app, move, refused };
  };

  // The holder can be this process, reading the file for the history: asleep, it could never let go.
  it("updates it once the hold clears, and never sleeps the thread", async () => {
    const { project, file, move } = setUp();
    holdFor(file, 1_500);
    const sleeps = vi.spyOn(Atomics, "wait");
    cleanups.push(() => sleeps.mockRestore());
    let answer: Response | undefined;
    const most = await mostAttemptsInOneTurn(file, async () => (answer = await move()));
    expect(sleeps).not.toHaveBeenCalled();
    expect(most).toBe(1);
    expect(await answer!.json()).toMatchObject({ updatedReferences: 2, unchangedReferences: [] });
    for (const path of [file, join(project, "z.html")])
      expect(readFileSync(path, "utf8")).toBe('<img src="sub/b.png">');
  }, 10_000);

  it("keeps an edit made to the held file during the wait", async () => {
    const { file, move, refused } = setUp();
    const release = holdFor(file, 60_000);
    const moving = move();
    await refused();
    writeFileSync(file, `${page}<p>new</p>`);
    release();
    expect((await moving).status).toBe(200);
    expect(readFileSync(file, "utf8")).toBe('<img src="sub/b.png"><p>new</p>');
  }, 10_000);

  it.each([
    ["on to a third name", "sub/c.png"],
    ["back again", "sub/a.png"],
  ])(
    "lets a second move, %s, wait for the first",
    async (_, last) => {
      const { file, move, refused } = setUp();
      const release = holdFor(file, 60_000);
      const first = move();
      await refused();
      const second = move("sub/b.png", last);
      await new Promise((resolve) => setImmediate(resolve));
      release();
      expect([(await first).status, (await second).status]).toEqual([200, 200]);
      expect(readFileSync(file, "utf8")).toBe(`<img src="${last}">`);
    },
    10_000,
  );

  it("stays ahead of a second move when an edit begun before it is held too", async () => {
    const { project, file, adapter, app, move, refused } = setUp();
    const other = join(project, "z.html");
    writeFileSync(other, `${page}<p id="gone">tag</p>`);
    let begin!: () => void;
    const begun = new Promise<void>((resolve) => (begin = resolve));
    const resolveProject = adapter.resolveProject;
    adapter.resolveProject = async (id) => {
      adapter.resolveProject = resolveProject;
      await begun;
      return resolveProject(id);
    };
    const edit = app.request(
      "http://localhost/projects/demo/file-mutations/remove-elements/z.html",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targets: [{ id: "gone" }] }),
      },
    );
    await vi.waitFor(() => expect(adapter.resolveProject).toBe(resolveProject));
    const releaseFile = holdFor(file, 60_000);
    const releaseOther = holdFor(other, 60_000);
    const first = move();
    await refused();
    begin();
    await new Promise((resolve) => setTimeout(resolve, 50));
    releaseOther();
    // Unqueued, the edit ends here and takes the first move's place in the queue with it.
    await Promise.race([edit, new Promise((resolve) => setTimeout(resolve, 1_000))]);
    const second = move("sub/b.png", "sub/c.png");
    await new Promise((resolve) => setTimeout(resolve, 50));
    releaseFile();
    const answers = await Promise.all([first, second, edit]);
    expect(answers.map(({ status }) => status)).toEqual([200, 200, 200]);
    for (const path of [file, other])
      expect(readFileSync(path, "utf8")).toContain('src="sub/c.png"');
    expect(readFileSync(other, "utf8")).not.toContain("tag");
  }, 20_000);

  it("waits for a file it may not even read for a moment", async () => {
    const { project, file, move } = setUp();
    const release = holdFor(file, 60_000);
    const read = vi.mocked(fs.readFileSync).getMockImplementation()!;
    let refusals = 3;
    vi.mocked(fs.readFileSync).mockImplementation(((path: string, options: "utf8") => {
      if (path === file && refusals-- > 0)
        throw Object.assign(new Error("EBUSY: the file is held"), { code: "EBUSY" });
      return read(path, options);
    }) as typeof fs.readFileSync);
    cleanups.push(() => void vi.mocked(fs.readFileSync).mockImplementation(read));
    release();
    expect(await (await move()).json()).toMatchObject({ updatedReferences: 2 });
    for (const path of [file, join(project, "z.html")])
      expect(readFileSync(path, "utf8")).toBe('<img src="sub/b.png">');
  }, 10_000);

  it.skipIf(process.getuid?.() === 0)(
    "names a read-only file as unchanged at once, without waiting for it",
    async () => {
      const { file, move } = setUp();
      holdFor(file, 0);
      chmodSync(file, 0o444);
      const waits = vi.spyOn(globalThis, "setTimeout");
      cleanups.push(() => waits.mockRestore());
      const answer = await move();
      expect(await answer.json()).toMatchObject({
        updatedReferences: 1,
        unchangedReferences: ["held.html"],
      });
      expect(waits.mock.calls.filter(([, ms]) => ms === 10)).toEqual([]);
    },
  );

  it("names a file held to the end as unchanged, and updates the others", async () => {
    const { project, file, move } = setUp();
    holdFor(file, 60_000, "EPERM");
    const answer = await move();
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({
      updatedReferences: 1,
      unchangedReferences: ["held.html"],
    });
    expect(readFileSync(join(project, "z.html"), "utf8")).toBe('<img src="sub/b.png">');
  }, 15_000);
});
