import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { isValidProjectId } from "./src/utils/projectRouting";
import {
  createStudioApi,
  openProjectHistory,
  type ProjectHistory,
  type ResolvedProject,
} from "@hyperframes/studio-server";
import type { ViteDevServer } from "vite";
import { createProjectSignatureCache, createViteAdapter } from "./vite.adapter";

import { previewChangeOwner, projectsToWatch } from "./vite.preview-watch";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "hf-project-routing-"));
  roots.push(root);
  const data = join(root, "data");
  const sessions = join(root, "sessions");
  mkdirSync(data);
  mkdirSync(sessions);
  // Project resolution does not call Vite's module loader.
  const adapter = createViteAdapter(
    data,
    {} as ViteDevServer,
    createProjectSignatureCache({ compute: () => "test" }),
    { historyRoot: join(root, "history") },
  );
  const app = createStudioApi(adapter);
  return { root, data, sessions, adapter, app };
}

async function opened(adapter: ReturnType<typeof createViteAdapter>, project: ResolvedProject) {
  const found = await adapter.history(project);
  return typeof found === "object" && found !== null ? found : null;
}

describe("Studio's dev server keeps each project's history", () => {
  it("serves it, so an edit Studio claims is the next undo, and opens it once per project", async () => {
    const { data, adapter, app } = fixture();
    mkdirSync(join(data, "demo"));
    writeFileSync(join(data, "demo", "index.html"), "A");
    const project = adapter.resolveProject("demo")!;
    const history = await opened(adapter, project);
    expect(await adapter.history!(project)).toBe(history);
    try {
      writeFileSync(join(data, "demo", "index.html"), "B");
      const claim = await app.request("http://localhost/projects/demo/history/claim", {
        method: "POST",
        body: JSON.stringify({ label: "Moved Title", paths: ["index.html"] }),
      });
      expect(await claim.json()).toMatchObject({ claimed: { id: expect.any(String) } });
      const list = await app.request("http://localhost/projects/demo/history");
      expect(await list.json()).toMatchObject({ back: { label: "Moved Title" } });
    } finally {
      await history?.close();
    }
  });

  it("opens a new project's own history once it takes the folder's path", async () => {
    const { data, adapter, app } = fixture();
    mkdirSync(join(data, "demo"));
    writeFileSync(join(data, "demo", "index.html"), "A");
    const old = await opened(adapter, adapter.resolveProject("demo")!);
    await old?.flush();
    renameSync(join(data, "demo"), join(data, "demo-moved"));
    mkdirSync(join(data, "demo"));
    writeFileSync(join(data, "demo", "index.html"), "new");

    const list = await app.request("http://localhost/projects/demo/history");
    expect(list.status).toBe(200);
    expect(existsSync(join(data, "demo", ".hyperframes", "history-id"))).toBe(true);
    const fresh = await opened(adapter, adapter.resolveProject("demo")!);
    expect(fresh?.projectId).not.toBe(old?.projectId);
    await fresh?.close();
  });
});

describe("Studio's dev server records outside edits", () => {
  it("opens the history for an edit its project watcher sees, and records it", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-project-history-watch-"));
    roots.push(root);
    const dir = join(root, "demo");
    mkdirSync(dir);
    writeFileSync(join(dir, "index.html"), "A");
    const historyRoot = join(root, "history");
    const other = await openProjectHistory({ projectDir: dir, historyRoot });
    writeFileSync(join(dir, "index.html"), "B");
    await other.claim({ kind: "person", name: "You" }, "Moved Title", ["index.html"]);
    await other.close();
    const changes = new EventEmitter();
    const adapter = createViteAdapter(
      root,
      {} as ViteDevServer,
      createProjectSignatureCache({ compute: () => "test" }),
      { historyRoot, followChanges: (onChange) => changes.on("change", onChange) },
    );
    const project = adapter.resolveProject("demo")!;
    expect(await adapter.historyState(project)).toMatchObject({ state: "free" });

    writeFileSync(join(dir, "index.html"), "C");
    changes.emit("change", join(project.dir, "index.html"));
    await vi.waitFor(
      async () => {
        const found = await adapter.historyState(project);
        expect(found?.state === "open" && found.history.list()).toHaveLength(2);
      },
      { timeout: 5_000 },
    );
    const found = await adapter.historyState(project);
    if (found?.state === "open") await found.history.close();
  });
});

describe("Studio's dev server started for one project, beside another of the same folder name", () => {
  const file = "http://localhost/projects/demo/files/note.txt";
  async function twoDemos(linkNow: (data: string, own: string, other: string) => void) {
    const { root, data, sessions } = fixture();
    const [own, other] = ["own", "other"].map((parent) => {
      const dir = join(root, parent, "demo");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "index.html"), parent);
      writeFileSync(join(dir, "note.txt"), parent);
      return dir;
    }) as [string, string];
    linkNow(join(data, "demo"), own, other);
    writeFileSync(join(sessions, "talk.json"), JSON.stringify({ projectId: "demo" }));
    const adapter = createViteAdapter(
      data,
      {} as ViteDevServer,
      createProjectSignatureCache({ compute: () => "test" }),
      { historyRoot: join(root, "history"), previewed: { id: "demo", dir: own } },
    );
    return { own, other, adapter, app: createStudioApi(adapter) };
  }

  it.each<[string, (link: string, own: string, other: string) => void]>([
    ["leads to the other", (link, _own, other) => symlinkSync(other, link, "junction")],
    ["is gone", () => {}],
  ])("reads and deletes in its own folder when the shared link %s", async (_, linkNow) => {
    const { own, other, adapter, app } = await twoDemos(linkNow);
    expect(adapter.resolveProject("demo")?.dir).toBe(realpathSync(own));
    expect(adapter.resolveProject("talk")?.dir).toBe(realpathSync(own));
    expect(await (await app.request(file)).json()).toMatchObject({ content: "own" });
    expect((await app.request(file, { method: "DELETE" })).status).toBe(200);
    expect([own, other].map((dir) => existsSync(join(dir, "note.txt")))).toEqual([false, true]);
  });

  it.each<[string, (link: string, own: string, other: string) => void]>([
    ["leads to the other", (link, _own, other) => symlinkSync(other, link, "junction")],
    ["is gone", () => {}],
  ])("lists its own folder under that name when the shared link %s", async (_, linkNow) => {
    const { own, adapter } = await twoDemos(linkNow);
    expect(await adapter.listProjects()).toMatchObject([{ id: "demo", dir: own }]);
  });

  it("watches each project once, by its real folder", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "hf-project-watch-")));
    roots.push(root);
    for (const dir of ["data/plain", "real/demo", "other/demo"])
      mkdirSync(join(root, dir), { recursive: true });
    symlinkSync(join(root, "real"), join(root, "alias"), "junction");
    symlinkSync(join(root, "other/demo"), join(root, "data/demo"), "junction");
    symlinkSync(join(root, "nowhere"), join(root, "data/broken"), "junction");
    const previewed = { id: "demo", dir: join(root, "alias/demo") };
    expect([...projectsToWatch(join(root, "data"), previewed)]).toEqual([
      [join(root, "real/demo"), "demo"],
      [join(root, "data/plain"), "plain"],
    ]);
    expect([...projectsToWatch(join(root, "none"), previewed)]).toEqual([
      [join(root, "real/demo"), "demo"],
    ]);
  });
});

describe("Studio's dev server retries a history whose folder changed while it opened", () => {
  it("opens it again on the next request", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-project-history-retry-"));
    roots.push(root);
    mkdirSync(join(root, "demo"));
    const history = {
      replacedAtPath: () => false,
      replacedNow: async () => false,
    } as unknown as ProjectHistory;
    const openHistory = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("now another project"), { name: "HistoryClosedError" }),
      )
      .mockResolvedValue(history);
    const adapter = createViteAdapter(
      root,
      {} as ViteDevServer,
      createProjectSignatureCache({ compute: () => "test" }),
      { openHistory },
    );
    expect(await adapter.history!(adapter.resolveProject("demo")!)).toBeNull();
    expect(await adapter.history!(adapter.resolveProject("demo")!)).toBe(history);
  });
});

describe("Studio's dev server closes the histories it opened when it stops", () => {
  it("closes each through the opener it was given, so an open edit keeps its label", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-project-history-close-"));
    roots.push(root);
    mkdirSync(join(root, "demo"));
    const httpServer = new EventEmitter();
    const close = vi.fn(async () => {});
    const openHistory = vi.fn(
      async () =>
        ({
          close,
          replacedAtPath: () => false,
          replacedNow: async () => false,
        }) as unknown as ProjectHistory,
    );
    const adapter = createViteAdapter(
      root,
      { httpServer } as unknown as ViteDevServer,
      createProjectSignatureCache({ compute: () => "test" }),
      { openHistory },
    );
    await adapter.history!(adapter.resolveProject("demo")!);
    httpServer.emit("close");
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(openHistory).toHaveBeenCalledOnce();
  });
});

describe("Vite project resolution boundary", () => {
  it.each(["C%3A", "C%3Ademo", "..%2Fsessions", "a%2Fb", "a%5Cb", "%2E%2E%2Fsessions", "a%00b"])(
    "rejects a router-decoded unsafe ID: %s",
    async (id) => {
      const { app } = fixture();
      expect((await app.request(`http://localhost/projects/${id}`)).status).toBe(404);
    },
  );

  it("preserves valid names, session aliases, and explicitly listed symlink projects", async () => {
    const { data, sessions, root, adapter, app } = fixture();
    const id = "..Mañana #1 50%";
    mkdirSync(join(data, id));
    expect((await app.request(`http://localhost/projects/${encodeURIComponent(id)}`)).status).toBe(
      200,
    );
    writeFileSync(join(sessions, "alias.json"), JSON.stringify({ projectId: id, title: "Title" }));
    expect(adapter.resolveProject("alias")?.id).toBe(id);
    const linked = join(root, "linked");
    mkdirSync(linked);
    symlinkSync(linked, join(data, "shortcut"), "junction");
    expect(adapter.resolveProject("shortcut")?.dir).toBe(realpathSync(linked));
  });

  it("rejects drive-relative IDs that Windows resolves as root or sibling aliases", () => {
    expect(win32.resolve("C:\\hf\\data", "C:")).toBe("C:\\hf\\data");
    expect(win32.resolve("C:\\hf\\data", "C:demo")).toBe("C:\\hf\\data\\demo");
    expect(isValidProjectId("C:")).toBe(false);
    expect(isValidProjectId("C:demo")).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "does not discover POSIX directory names outside the portable ID contract",
    async () => {
      const { data, adapter } = fixture();
      for (const id of ["valid", "bad\\name", "bad\nname", "C:demo"]) {
        mkdirSync(join(data, id));
        writeFileSync(join(data, id, "index.html"), "<html></html>");
      }
      expect((await adapter.listProjects()).map((project) => project.id)).toEqual(["valid"]);
    },
  );

  it("opens a folder named with a colon, which Windows would read as a file stream and refuses", () => {
    const { data, sessions, adapter } = fixture();
    const id = "Customer story: Northwind";
    mkdirSync(join(data, "demo"));
    if (process.platform !== "win32") {
      mkdirSync(join(data, id));
      expect(adapter.resolveProject(id)?.id).toBe(id);
    }
    writeFileSync(join(sessions, "alias.json"), JSON.stringify({ projectId: id }));
    writeFileSync(
      join(sessions, "stream.json"),
      JSON.stringify({ projectId: "demo::$INDEX_ALLOCATION" }),
    );
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      expect(adapter.resolveProject(id)).toBeNull();
      expect(adapter.resolveProject("demo::$INDEX_ALLOCATION")).toBeNull();
      expect(adapter.resolveProject("alias")).toBeNull();
      expect(adapter.resolveProject("stream")).toBeNull();
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("rejects traversal in a session's project mapping", () => {
    const { sessions, adapter } = fixture();
    writeFileSync(join(sessions, "alias.json"), JSON.stringify({ projectId: "../sessions" }));
    expect(adapter.resolveProject("alias")).toBeNull();
  });
});

describe("dynamic preview ownership", () => {
  it.each([false, true])("registers a project opened after startup (symlink: %s)", (linked) => {
    const { root, data, sessions } = fixture();
    const owners = new Map<string, string>();
    const watched: string[] = [];
    const cache = createProjectSignatureCache({
      compute: () => "signature",
      watch: (dir) => {
        // Ownership must exist before newly watched files can emit events.
        expect(previewChangeOwner(owners, join(dir, "index.html"))?.projectId).toBe("new-project");
        watched.push(dir);
      },
    });
    const adapter = createViteAdapter(data, {} as ViteDevServer, cache, {
      onResolveProject: (project) => owners.set(project.dir, project.id),
    });
    expect(adapter.resolveProject("new-project")).toBeNull();
    expect(owners.size).toBe(0);
    const dir = linked ? join(root, "different-target-name") : join(data, "new-project");
    mkdirSync(dir);
    if (linked) symlinkSync(dir, join(data, "new-project"), "junction");
    writeFileSync(join(dir, "index.html"), "before");
    writeFileSync(join(sessions, "alias.json"), JSON.stringify({ projectId: "new-project" }));
    const project = adapter.resolveProject(linked ? "alias" : "new-project")!;
    cache.get(project.dir);
    writeFileSync(join(dir, "index.html"), "after");
    expect(watched).toEqual([realpathSync(dir)]);
    expect(previewChangeOwner(owners, join(realpathSync(dir), "index.html"))?.projectId).toBe(
      "new-project",
    );
  });
});

describe("Studio's dev server and the catalog", () => {
  it("answers every install with a 501 that points to hyperframes preview", async () => {
    const { data, app } = fixture();
    mkdirSync(join(data, "demo"));
    writeFileSync(join(data, "demo", "index.html"), "A");

    const response = await app.request("http://localhost/projects/demo/registry/install", {
      method: "POST",
      body: JSON.stringify({ blockName: "ai-chat-reveal" }),
    });

    expect(response.status).toBe(501);
    expect(await response.json()).toEqual({
      error: "Installing catalog items needs hyperframes preview",
    });
  });
});

it.skipIf(process.platform === "win32")(
  "prints no control or direction character of a folder's name when its history cannot open",
  async () => {
    const { data, adapter } = fixture();
    const dir = join(data, "film\u001b[2J\u009b31m\u202egnp");
    mkdirSync(join(dir, ".hyperframes"), { recursive: true });
    writeFileSync(join(dir, ".hyperframes", "history-id"), "not an id");
    const printed: unknown[][] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((...line) => void printed.push(line));

    const found = await adapter.history({ id: "demo", dir }).finally(() => warn.mockRestore());

    expect(found).toBeNull();
    const line = String(printed[0]);
    expect(line).toContain("history is off for film\\x1b[2J\\x9b31m\\u202egnp: ");
    expect(line).not.toMatch(/[\p{Cc}\u2028-\u202e\u2066-\u2069]/u);
  },
);
