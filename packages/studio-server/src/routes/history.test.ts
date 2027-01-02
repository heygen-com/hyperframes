// @vitest-environment node
import {
  PREVIEW_NONCE_HEADER,
  previewProof,
  STUDIO_KEY_HEADER,
  studioClientKey,
  studioLinkCodeState,
} from "@hyperframes/core/preview-proof";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStudioApi } from "../createStudioApi";
import { DELETED_VERSION, fileContentVersion, identifyFileWrite } from "../helpers/fileVersion";
import { openProjectHistory, type ProjectHistory } from "../history/projectHistory";
import {
  HELD_ELSEWHERE_MESSAGE,
  HISTORY_HELD_ELSEWHERE,
  type HistoryHeldElsewhere,
} from "../history/heldElsewhere";
import { START } from "../history/historyLog";
import { HistoryBusyError } from "../history/ownerLock";
import { createHeldHistory } from "../history/heldHistory";
import { historyCache } from "../history/historyCache";
import { createProjectSignature, resolveProjectSignature } from "../helpers/projectSignature";
import type { StudioApiAdapter } from "../types";

// Media copies wait on `held`, so a test can keep the first open's media copy running.
const mediaCopy = vi.hoisted(() => ({ held: null as Promise<void> | null }));
vi.mock("../history/blobStore", async (importOriginal) => {
  const real = await importOriginal<typeof import("../history/blobStore")>();
  return {
    ...real,
    openBlobStore: async (dir: string) => {
      const store = await real.openBlobStore(dir);
      return {
        ...store,
        put: (async (path, ...rest) => {
          if (path.endsWith(".bin")) await mediaCopy.held;
          return store.put(path, ...rest);
        }) satisfies typeof store.put,
      };
    },
  };
});

const cleanup: Array<() => unknown> = [];

afterEach(async () => {
  mediaCopy.held = null;
  for (const step of cleanup.splice(0).reverse()) await step();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function apiFor(projectDir: string, history?: ProjectHistory | HistoryHeldElsewhere) {
  const adapter = {
    listProjects: () => [],
    resolveProject: (id: string) => (id === "demo" ? { id, dir: projectDir } : null),
    ...(history && { history: () => history }),
  } as unknown as StudioApiAdapter;
  const api = createStudioApi(adapter);
  return (path: string, body?: object, headers?: Record<string, string>) =>
    api.request(
      `/projects/demo/history${path}`,
      body ? { method: "POST", body: JSON.stringify(body), headers } : undefined,
    );
}

/** A project whose index.html reads "A", its history opened on first use as both hosts do. */
function lazyHistoryProject() {
  const projectDir = tempDir("hf-history-first-write-");
  const file = join(projectDir, "index.html");
  writeFileSync(file, "A");
  const historyRoot = tempDir("hf-history-first-write-root-");
  const histories = historyCache((dir) => openProjectHistory({ projectDir: dir, historyRoot }));
  cleanup.push(() => histories.closeAll());
  const api = createStudioApi({
    listProjects: () => [],
    resolveProject: (id: string) => (id === "demo" ? { id, dir: projectDir } : null),
    history: (project: { dir: string }) => histories.get(project.dir),
  } as unknown as StudioApiAdapter);
  const post = (path: string, body: object) =>
    api.request(`/projects/demo/history${path}`, { method: "POST", body: JSON.stringify(body) });
  const put = (content: string) =>
    api.request("/projects/demo/files/index.html", {
      method: "PUT",
      body: content,
      headers: { "If-Match": fileContentVersion("A") },
    });
  return { projectDir, file, histories, api, post, put };
}

function editIdsFixture(count: number): string[] {
  return Array.from(
    { length: count },
    (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  );
}

async function claimFirstWrite(post: ReturnType<typeof lazyHistoryProject>["post"]) {
  const reply = await post("/claim", {
    label: "Color",
    paths: ["index.html"],
    overwrote: { "index.html": fileContentVersion("A") },
  });
  return ((await reply.json()) as { claimed: unknown }).claimed;
}

/** A project whose index.html reads "A", with its history and the routes over it. */
async function demoProject({ quietMs }: { quietMs?: number } = {}) {
  const projectDir = tempDir("hf-history-routes-");
  writeFileSync(join(projectDir, "index.html"), "A");
  const history = await openProjectHistory({
    projectDir,
    historyRoot: tempDir("hf-history-routes-root-"),
    ...(quietMs && { quietMs }),
  });
  cleanup.push(() => history.close());
  return { projectDir, history, call: apiFor(projectDir, history) };
}

describe("history routes", () => {
  it("undoes and redoes an edit that also took an earlier version's empty tags out", async () => {
    const pair = '<head data-hf-id="hf-1"></head><body data-hf-id="hf-2"></body>';
    const damaged =
      `<!DOCTYPE html>\n<html>\n<head>\n</head>\n<body>\n<div data-composition-id="main" data-duration="4">${pair}` +
      `<video id="a" src="a.mp4" data-start="0" data-duration="4"></video></div>\n</body>\n</html>\n`;
    const { file, api, post, put } = lazyHistoryProject();
    expect((await put(damaged)).status).toBe(200);
    await post("/checkpoint", {});
    const split = await api.request("/projects/demo/file-mutations/split-element/index.html", {
      method: "POST",
      body: JSON.stringify({ target: { id: "a" }, splitTime: 2, newId: "b" }),
    });
    expect(await split.json()).toMatchObject({ ok: true, changed: true });
    const repaired = readFileSync(file, "utf-8");
    expect(repaired).not.toContain(pair);
    expect(repaired).toContain('id="b"');
    await post("/checkpoint", {});
    expect((await post("/step", { direction: "back" })).status).toBe(200);
    expect(readFileSync(file, "utf-8")).toBe(damaged);
    expect((await post("/step", { direction: "forward" })).status).toBe(200);
    expect(readFileSync(file, "utf-8")).toBe(repaired);
  });

  it.each([
    ["outside", 0],
    ["agent turn", 0],
    ["outside", 11_000],
    ["agent turn", 11_000],
  ])(
    "keep the %s write that landed between Studio's read and its patch when Studio's edit is undone (claim %d ms later)",
    async (writer, claimDelayMs) => {
      const projectDir = tempDir("hf-history-outside-patch-");
      const file = join(projectDir, "index.html");
      writeFileSync(file, '<h1 id="title">A</h1>');
      const history = await openProjectHistory({
        projectDir,
        historyRoot: tempDir("hf-history-outside-patch-root-"),
      });
      cleanup.push(() => history.close());
      const call = apiFor(projectDir, history);
      const api = createStudioApi({
        listProjects: () => [],
        resolveProject: (id: string) => (id === "demo" ? { id, dir: projectDir } : null),
        history: () => history,
      } as unknown as StudioApiAdapter);

      const studioRead = readFileSync(file, "utf-8");
      const turn =
        writer === "agent turn"
          ? await history.beginWindow({ kind: "agent", name: "Agent" }, "Agent turn")
          : null;
      writeFileSync(file, '<h1 id="title">B</h1>');
      const patched = await api.request("/projects/demo/file-mutations/patch-element/index.html", {
        method: "POST",
        body: JSON.stringify({
          target: { id: "title" },
          operations: [{ type: "inline-style", property: "color", value: "red" }],
        }),
      });
      expect(await patched.json()).toMatchObject({ ok: true, changed: true });
      if (claimDelayMs) {
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + claimDelayMs });
        cleanup.push(() => vi.useRealTimers());
      }
      await call("/claim", {
        label: "Color",
        paths: ["index.html"],
        overwrote: { "index.html": fileContentVersion(studioRead) },
      });

      await turn?.close();

      expect(await (await call("/step", { direction: "back" })).json()).toMatchObject({ ok: true });
      expect(readFileSync(file, "utf-8")).toBe('<h1 id="title">B</h1>');
    },
  );

  it("drop the host's cached signature before an undo answers, so the next preview is the restored build", async () => {
    const { projectDir, history } = await demoProject();
    let cached: string | null = null;
    const adapter = {
      listProjects: () => [],
      resolveProject: (id: string) => (id === "demo" ? { id, dir: projectDir } : null),
      history: () => history,
      getProjectSignature: (dir: string) => (cached ??= createProjectSignature(dir)),
      invalidateProjectSignature: () => (cached = null),
    } as unknown as StudioApiAdapter;
    const api = createStudioApi(adapter);
    const call = (path: string, body: object) =>
      api.request(`/projects/demo/history${path}`, { method: "POST", body: JSON.stringify(body) });
    const { windowId } = await (await call("/window", { label: "Retitle" })).json();
    writeFileSync(join(projectDir, "index.html"), "Bee");
    await call(`/window/${windowId}/close`, {});
    // A thumbnail request caches the edited build's signature; the watcher that clears it lags the undo.
    const edited = resolveProjectSignature(adapter, projectDir);

    expect(await (await call("/step", { direction: "back" })).json()).toMatchObject({ ok: true });
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe("A");
    expect(resolveProjectSignature(adapter, projectDir)).not.toBe(edited);
  });

  it("record a Studio edit window as the person's entry, and step back undoes it", async () => {
    const { projectDir, call } = await demoProject();

    const { windowId } = await (await call("/window", { label: "Moved Title" })).json();
    writeFileSync(join(projectDir, "index.html"), "B");
    const { entry } = await (await call(`/window/${windowId}/close`, {})).json();
    expect(entry).toMatchObject({ label: "Moved Title", who: { kind: "person", name: "You" } });

    const step = await (await call("/step", { direction: "back" })).json();
    expect(step).toMatchObject({ ok: true, entry: { label: "Undid: Moved Title" } });
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe("A");
    expect((await (await call("")).json()).entries).toHaveLength(2);
  });

  it("record an agent that names itself as the writer of its window and of its undo", async () => {
    const { projectDir, call } = await demoProject();
    const agent = { kind: "agent", name: "Claude" };

    const { windowId } = await (
      await call("/window", { label: "Bigger title", who: agent })
    ).json();
    writeFileSync(join(projectDir, "index.html"), "B");
    const { entry } = await (await call(`/window/${windowId}/close`, {})).json();
    expect(entry.who).toEqual(agent);

    const undo = await (await call("/undo", { entryId: windowId, who: agent })).json();
    expect(undo.entry).toMatchObject({ who: agent, label: "Undid: Bigger title" });
    const restore = await (await call("/restore", { point: windowId, who: { name: "x" } })).json();
    expect(restore.who, "only an agent names itself").toEqual({ kind: "person", name: "You" });
  });

  it("name the writer of a later change when Cmd+Z refuses the person's edit under it", async () => {
    const { projectDir, call } = await demoProject();
    const codex = { kind: "agent", name: "Codex" };
    const { windowId } = await (await call("/window", { label: "Moved Title" })).json();
    writeFileSync(join(projectDir, "index.html"), "B");
    await call(`/window/${windowId}/close`, {});
    const turn = await (await call("/window", { label: "Retitle", who: codex })).json();
    writeFileSync(join(projectDir, "index.html"), "C");
    await call(`/window/${turn.windowId}/close`, {});

    expect(await (await call("/step", { direction: "back" })).json()).toEqual({
      ok: false,
      conflict: { files: ["index.html"], newer: [turn.windowId], writers: [codex] },
    });
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe("C");
  });

  it("serve a kept file's bytes by hash, and nothing for a hash that is not one", async () => {
    const { projectDir, call } = await demoProject();
    const outsideHistory = `${"../".repeat(40)}${projectDir.slice(1)}/index.html`;
    const { windowId } = await (await call("/window", { label: "Edit" })).json();
    writeFileSync(join(projectDir, "index.html"), "B");
    const { entry } = await (await call(`/window/${windowId}/close`, {})).json();

    expect(await (await call(`/blob/${entry.files[0].before}`)).text()).toBe("A");
    expect((await call(`/blob/${"0".repeat(64)}`)).status).toBe(404);
    expect((await call(`/blob/${encodeURIComponent(outsideHistory)}`)).status).toBe(404);
  });

  // fails without the fix: the redo of an undo that kept its file changes no file, so it named no paths.
  it("name the file a redo of a kept upload will write", async () => {
    const { projectDir, history, call } = await demoProject();
    const you = { kind: "person", name: "You" } as const;
    mkdirSync(join(projectDir, "assets"));
    writeFileSync(join(projectDir, "assets/song.mp3"), "mp3");
    await history.claim(you, "Uploaded", ["assets/song.mp3"]);
    writeFileSync(join(projectDir, "index.html"), '<audio src="assets/song.mp3"></audio>');
    await history.claim({ kind: "agent", name: "Agent" }, "Music", ["index.html"]);
    expect(await history.step("back", you)).toMatchObject({ ok: true });
    expect(await (await call("")).json()).toMatchObject({
      forward: { label: "Undid: Uploaded", paths: ["assets/song.mp3"] },
    });
  });

  it("name what Cmd+Z and Cmd+Shift+Z would revert next", async () => {
    const { projectDir, call } = await demoProject();
    expect(await (await call("")).json()).toMatchObject({ back: null, forward: null });

    const { windowId } = await (await call("/window", { label: "Moved Title" })).json();
    writeFileSync(join(projectDir, "index.html"), "B");
    await call(`/window/${windowId}/close`, {});
    expect(await (await call("")).json()).toMatchObject({
      back: { id: windowId, label: "Moved Title", paths: ["index.html"] },
      forward: null,
    });

    await call("/step", { direction: "back" });
    expect(await (await call("")).json()).toMatchObject({
      back: null,
      forward: { label: "Undid: Moved Title" },
    });
  });

  it("name the person's own newest change, not an agent's later write", async () => {
    const { projectDir, history, call } = await demoProject();
    const write = (text: string) => writeFileSync(join(projectDir, "index.html"), text);
    const agent = { kind: "agent" as const, name: "Agent" };
    const you = { kind: "person" as const, name: "You" };
    const window = await history.beginWindow(agent, "Agent turn");
    write("B");
    await history.claim(you, "sweep", []);
    write("C");
    await history.claim(you, "Dragged Title", ["index.html"], {
      coalesceKey: "drag",
      idleMs: 60_000,
      overwrote: { "index.html": fileContentVersion("B") },
    });
    write("D");
    await window.close();
    await history.flush();
    expect((await (await call("")).json()).back).toMatchObject({ label: "Dragged Title" });
  });

  it.each([
    ["a save that landed between Studio's read and its write", ["save B", "patch"], "B"],
    ["its start, when Studio wrote the edit as two patches", ["patch", "patch"], "A"],
    ["a save before Studio's patch and its whole-file follow-up", ["save B", "patch", "put"], "B"],
    [
      "its start, when Studio's patches came back to earlier bytes",
      ["patch", "patch", "unpatch"],
      "A",
    ],
  ])("undo Studio's element edit back to %s", async (_, steps, undoneTo) => {
    const { projectDir, history } = await demoProject();
    const index = join(projectDir, "index.html");
    const saved = (text: string) => `<h1 id="title">${text}</h1>`;
    writeFileSync(index, saved("A"));
    await history.flush();
    const api = createStudioApi({
      listProjects: () => [],
      resolveProject: (id: string) => (id === "demo" ? { id, dir: projectDir } : null),
      history: () => history,
    } as unknown as StudioApiAdapter);
    const post = (path: string, body: object) =>
      api.request(`/projects/demo${path}`, { method: "POST", body: JSON.stringify(body) });

    let zIndex = 1;
    for (const step of steps) {
      if (step === "save B") writeFileSync(index, saved("B"));
      const current = readFileSync(index, "utf-8");
      const written =
        step === "patch" || step === "unpatch"
          ? await post("/file-mutations/patch-element/index.html", {
              target: { id: "title" },
              operations: [
                {
                  type: "inline-style",
                  property: "z-index",
                  value: String(step === "patch" ? ++zIndex : --zIndex),
                },
              ],
            })
          : step === "put"
            ? await api.request("/projects/demo/files/index.html", {
                method: "PUT",
                headers: { "If-Match": fileContentVersion(current) },
                body: `${current}<style>@font-face{}</style>`,
              })
            : null;
      expect(written?.status ?? 200).toBe(200);
    }
    await post("/history/claim", {
      label: "Moved Title",
      paths: ["index.html"],
      overwrote: { "index.html": fileContentVersion(saved("A")) },
    });
    expect(await (await post("/history/step", { direction: "back" })).json()).toMatchObject({
      ok: true,
      entry: { label: "Undid: Moved Title" },
    });
    expect(readFileSync(index, "utf-8")).toBe(saved(undoneTo));
  });

  it("echo the edit ids of a claim next to the claimed entry, without storing them", async () => {
    const { call, history } = await demoProject();
    const ids = editIdsFixture(3);
    const reply = await call("/claim", {
      label: "Moved Title",
      paths: ["index.html"],
      editIds: [...ids, ids[0]],
    });
    expect(reply.status).toBe(200);
    expect(((await reply.json()) as { editIds: string[] }).editIds).toEqual(ids);
    expect(JSON.stringify(history.list())).not.toContain(ids[0]);
    const bare = await call("/claim", { label: "Again", paths: ["index.html"] });
    expect(((await bare.json()) as { editIds: string[] }).editIds).toEqual([]);
  });

  it.each([
    ["a non-UUID id", ["not-a-uuid"]],
    ["a non-string id", [7]],
    ["more than 16 ids", editIdsFixture(17)],
    ["a value that is not a list", "00000000-0000-4000-8000-000000000000"],
  ])("refuse a claim naming %s", async (_name, editIds) => {
    const { call, history } = await demoProject();
    const before = history.list().length;
    const reply = await call("/claim", { label: "Moved Title", paths: ["index.html"], editIds });
    expect(reply.status).toBe(400);
    expect(history.list()).toHaveLength(before);
  });

  it("hold a gesture claimed without idleMs until another key, however long it pauses", async () => {
    const { projectDir, history, call } = await demoProject({ quietMs: 30 });
    const drag = (text: string) => {
      writeFileSync(join(projectDir, "index.html"), text);
      return call("/claim", {
        label: "Dragged Title",
        paths: ["index.html"],
        coalesceKey: "drag",
        idleMs: null,
      });
    };
    await drag("B");
    await new Promise((resolve) => setTimeout(resolve, 150));
    await drag("C");
    await history.flush();
    expect(history.list().map((entry) => entry.label)).toEqual(["Dragged Title"]);
  });

  it("label an undo's writes with Studio's write token, so their echo reads as Studio's own", async () => {
    const { projectDir, call } = await demoProject();
    writeFileSync(join(projectDir, "index.html"), "B");
    await call("/claim", { label: "Moved Title", paths: ["index.html"] });
    await call("/step", { direction: "back" }, { "X-Hyperframes-Write-Token": "studio-1" });
    expect(readFileSync(join(projectDir, "index.html"), "utf8")).toBe("A");
    expect(
      identifyFileWrite(join(projectDir, "index.html"), fileContentVersion("A")),
    ).toMatchObject({
      path: "index.html",
      writeToken: "studio-1",
    });
  });

  it("label a deletion an undo makes with Studio's write token too", async () => {
    const { projectDir, call } = await demoProject();
    writeFileSync(join(projectDir, "extra.html"), "added");
    await call("/claim", { label: "Added a section", paths: ["extra.html"] });
    await call("/step", { direction: "back" }, { "X-Hyperframes-Write-Token": "studio-2" });
    expect(existsSync(join(projectDir, "extra.html"))).toBe(false);
    expect(identifyFileWrite(join(projectDir, "extra.html"), DELETED_VERSION)).toMatchObject({
      writeToken: "studio-2",
    });
  });

  it("cap a window's idle time at ten minutes, and pass the version Studio overwrote to its claim", async () => {
    const { history, call } = await demoProject();
    const beginWindow = vi.spyOn(history, "beginWindow");
    const claim = vi.spyOn(history, "claim");
    await call("/window", { label: "Dragged", idleMs: 1e12 });
    expect(beginWindow).toHaveBeenCalledWith(expect.anything(), "Dragged", { idleMs: 600_000 });
    await call("/claim", {
      label: "Moved",
      paths: ["index.html"],
      overwrote: { "index.html": "v", x: 1 },
    });
    expect(claim).toHaveBeenCalledWith(expect.anything(), "Moved", ["index.html"], {
      overwrote: { "index.html": "v" },
    });
  });

  it("claim what Studio just wrote as the person's entry, under the edit's label", async () => {
    const { projectDir, call } = await demoProject();
    writeFileSync(join(projectDir, "index.html"), "B");
    const { claimed } = await (
      await call("/claim", { label: "Moved Title", paths: ["index.html", 7] })
    ).json();
    const { entries, back } = await (await call("")).json();
    expect(entries).toMatchObject([{ id: claimed.id, label: "Moved Title", who: { name: "You" } }]);
    expect(back).toMatchObject({ id: claimed.id, label: "Moved Title" });
  });

  it("undo Studio's first write when that write is what opens the project's history", async () => {
    const { file, put, post } = lazyHistoryProject();

    expect((await put("B")).status).toBe(200);
    expect(await claimFirstWrite(post)).not.toBeNull();
    expect(await (await post("/step", { direction: "back" })).json()).toMatchObject({ ok: true });
    expect(readFileSync(file, "utf-8")).toBe("A");
  });

  it("save and undo the first edit while the project's media is still being copied in", async () => {
    let finishCopy = () => {};
    mediaCopy.held = new Promise<void>((resolve) => (finishCopy = resolve));
    const { projectDir, file, put, post, histories } = lazyHistoryProject();
    writeFileSync(join(projectDir, "clip.bin"), Buffer.alloc(4 * 1024 ** 2, 7));

    // The copy stays held until finishCopy, so a save or claim that waited on it never returns.
    expect((await put("B")).status).toBe(200);
    expect(await claimFirstWrite(post)).not.toBeNull();
    await post("/step", { direction: "back" });
    expect(readFileSync(file, "utf-8")).toBe("A");

    finishCopy();
    const history = (await histories.get(projectDir))!;
    await vi.waitFor(() => expect(history.peek(START)).toHaveProperty(["clip.bin"]), {
      timeout: 10_000,
    });
    await history.flush();
    expect(history.list().map((entry) => entry.label)).toEqual(["Color", "Undid: Color"]);
  });

  it("undo Studio's overwrite of media whose first copy was still running", async () => {
    let finishCopy = () => {};
    mediaCopy.held = new Promise<void>((resolve) => (finishCopy = resolve));
    const { projectDir, api, post } = lazyHistoryProject();
    const clip = join(projectDir, "clip.bin");
    const original = Buffer.alloc(4 * 1024 ** 2, 7);
    writeFileSync(clip, original);
    await post("/claim", { label: "Nothing", paths: [] });

    const written = await api.request("/projects/demo/files/clip.bin", {
      method: "PUT",
      body: Buffer.alloc(4 * 1024 ** 2, 9),
      headers: { "If-Match": fileContentVersion(original) },
    });
    expect(written.status).toBe(200);
    finishCopy();
    const claimed = await post("/claim", {
      label: "Replace clip",
      paths: ["clip.bin"],
      overwrote: { "clip.bin": fileContentVersion(original) },
    });
    expect(((await claimed.json()) as { claimed: unknown }).claimed).not.toBeNull();

    await post("/step", { direction: "back" });
    expect(readFileSync(clip).equals(original)).toBe(true);
  });

  it("validates DOM targets and stores only targets of changed files", async () => {
    const { projectDir, call } = await demoProject();
    writeFileSync(join(projectDir, "index.html"), "B");
    await call("/claim", {
      label: "Title",
      paths: ["index.html"],
      targets: [
        { file: "index.html", id: "title", selector: ".title", selectorIndex: 0, junk: "ignored" },
        { file: "../outside.html", id: "outside" },
        { file: "unchanged.html", id: "other" },
        { file: "index.html", selector: ".word", selectorIndex: -1 },
        { file: "index.html" },
        null,
        "bad",
      ],
    });
    const { entries } = await (await call("")).json();
    expect(entries[0].targets).toEqual([
      { file: "index.html", id: "title", selector: ".title", selectorIndex: 0 },
      { file: "index.html", selector: ".word" },
    ]);
  });

  it("keeps a target's layer name, trimmed and capped, and never as its only identity", async () => {
    const { projectDir, call } = await demoProject();
    writeFileSync(join(projectDir, "index.html"), "B");
    await call("/claim", {
      label: "Move layer",
      paths: ["index.html"],
      targets: [
        { file: "index.html", id: "title", name: "  Title  " },
        { file: "index.html", id: "long", name: "x".repeat(500) },
        { file: "index.html", id: "empty", name: "   " },
        { file: "index.html", id: "typed", name: 7 },
        { file: "index.html", name: "Nameless but no identity" },
      ],
    });
    const { entries } = await (await call("")).json();
    expect(entries[0].targets).toEqual([
      { file: "index.html", id: "title", name: "Title" },
      { file: "index.html", id: "long", name: "x".repeat(200) },
      { file: "index.html", id: "empty" },
      { file: "index.html", id: "typed" },
    ]);
  });

  it("end a window given idleMs by itself once its writes stop", async () => {
    const { projectDir, call } = await demoProject();

    const { windowId } = await (
      await call("/window", { label: "Dragged Title", idleMs: 50 })
    ).json();
    writeFileSync(join(projectDir, "index.html"), "B");
    await vi.waitFor(
      async () =>
        expect((await (await call("")).json()).entries).toMatchObject([{ label: "Dragged Title" }]),
      { timeout: 10_000, interval: 50 },
    );
    const { entry } = await (await call(`/window/${windowId}/close`, {})).json();
    expect(entry).toMatchObject({ id: windowId, label: "Dragged Title" });
  });

  it("refuse to close a window through another project's route", async () => {
    const projects = new Map<string, { dir: string; history: ProjectHistory }>();
    for (const id of ["demo", "other"]) {
      const dir = tempDir("hf-history-routes-");
      writeFileSync(join(dir, "index.html"), "A");
      const history = await openProjectHistory({
        projectDir: dir,
        historyRoot: tempDir("hf-history-routes-root-"),
      });
      cleanup.push(() => history.close());
      projects.set(id, { dir, history });
    }
    const api = createStudioApi({
      listProjects: () => [],
      resolveProject: (id: string) =>
        projects.has(id) ? { id, dir: projects.get(id)!.dir } : null,
      history: (project: { id: string }) => projects.get(project.id)!.history,
    } as unknown as StudioApiAdapter);
    const post = (id: string, path: string, body: object) =>
      api.request(`/projects/${id}/history${path}`, { method: "POST", body: JSON.stringify(body) });

    const { windowId } = await (await post("demo", "/window", { label: "Moved Title" })).json();
    expect((await post("other", `/window/${windowId}/close`, {})).status).toBe(409);
    expect((await post("demo", `/window/${windowId}/close`, {})).status).toBe(200);
  });

  it("answer 404 when the host keeps no history for the project", async () => {
    const call = apiFor(tempDir("hf-history-routes-none-"));
    expect((await call("")).status).toBe(404);
  });

  it.each([
    [409, "/step", { direction: "back" }],
    [409, "/undo", { entryId: "e" }],
    [409, "/restore", { point: "e" }],
    [409, "/pin", { entryId: "e", pinned: true }],
    [409, "/window", { label: "Color" }],
    [404, "", undefined],
    [404, "/peek/e", undefined],
    [404, `/blob/${"0".repeat(64)}`, undefined],
    [404, "/claim", { label: "Color", paths: [] }],
    [404, "/checkpoint", {}],
  ])("answer %d at history%s while another app holds it", async (status, path, body) => {
    const call = apiFor(tempDir("hf-history-routes-held-"), HISTORY_HELD_ELSEWHERE);
    const reply = await call(path, body);
    expect([reply.status, await reply.json()]).toEqual([
      status,
      { error: HELD_ELSEWHERE_MESSAGE, heldElsewhere: true },
    ]);
  });

  it("answers the state route held, free and open without opening a history the host has not opened", async () => {
    const projectDir = tempDir("hf-history-routes-state-");
    writeFileSync(join(projectDir, "index.html"), "A");
    const historyRoot = tempDir("hf-history-routes-state-root-");
    const owner = await openProjectHistory({ projectDir, historyRoot });
    writeFileSync(join(projectDir, "index.html"), "B");
    await owner.claim({ kind: "person", name: "You" }, "Moved Title", ["index.html"]);
    await owner.close();
    const kept = createHeldHistory({ projectDir, historyRoot });
    cleanup.push(() => kept.close());
    const api = createStudioApi({
      listProjects: () => [],
      resolveProject: (id: string) => (id === "demo" ? { id, dir: projectDir } : null),
      history: () => kept.get(),
      historyState: () => kept.state(),
    } as unknown as StudioApiAdapter);
    const state = async () => (await api.request("/projects/demo/history/state")).json();

    expect(await state()).toMatchObject({
      state: "free",
      back: { label: "Undo", paths: ["index.html"] },
      forward: null,
    });
    const other = await openProjectHistory({ projectDir, historyRoot });
    expect(await state()).toEqual({ state: "held" });
    await other.close();

    expect(await state()).toMatchObject({ state: "free" });
    await api.request("/projects/demo/history/step", {
      method: "POST",
      body: JSON.stringify({ direction: "back" }),
    });
    expect(await state()).toMatchObject({
      state: "open",
      back: null,
      forward: { label: "Undid: Moved Title" },
    });
  });

  it("answers held from the state route when the host's history is busy and its owner cannot be reached", async () => {
    const api = createStudioApi({
      listProjects: () => [],
      resolveProject: (id: string) =>
        id === "demo" ? { id, dir: tempDir("hf-state-busy-") } : null,
      history: () => Promise.reject(new HistoryBusyError(process.pid)),
    } as unknown as StudioApiAdapter);
    const reply = await api.request("/projects/demo/history/state");
    expect([reply.status, await reply.json()]).toEqual([200, { state: "held" }]);
  });

  it("forwards to the history's owner without the Studio link code", async () => {
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (target: string) => {
        asked.push(String(target));
        return new Response(JSON.stringify({ state: "free" }), {
          headers: { "content-type": "application/json" },
        });
      }),
    );
    try {
      const api = createStudioApi({
        listProjects: () => [],
        resolveProject: (id: string) =>
          id === "demo" ? { id, dir: tempDir("hf-state-forward-") } : null,
        history: () =>
          Promise.reject(
            new HistoryBusyError(process.pid, "http://127.0.0.1:4999/api/projects/demo/history"),
          ),
      } as unknown as StudioApiAdapter);
      await api.request("/projects/demo/history/state?hf_key=1.abc&t=2");
      expect(asked).toContain("http://127.0.0.1:4999/api/projects/demo/history/state?t=2");
      expect(asked.join(" ")).not.toContain("hf_key");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not open the history for the selection an idle tab publishes, but does for a write", async () => {
    const history = vi.fn(() => null);
    const projectDir = tempDir("hf-state-selection-");
    writeFileSync(join(projectDir, "index.html"), "A");
    const api = createStudioApi({
      listProjects: () => [],
      resolveProject: (id: string) => (id === "demo" ? { id, dir: projectDir } : null),
      history,
    } as unknown as StudioApiAdapter);

    await api.request("/projects/demo/selection", {
      method: "PUT",
      body: JSON.stringify({ selection: null }),
    });
    expect(history).not.toHaveBeenCalled();

    await api.request("/projects/demo/files/index.html", {
      method: "PUT",
      body: JSON.stringify({ content: "B" }),
    });
    expect(history).toHaveBeenCalled();

    history.mockClear();
    await api.request("/projects/demo/files/selection", {
      method: "PUT",
      body: JSON.stringify({ content: "B" }),
    });
    expect(history).toHaveBeenCalled();
  });

  it("keeps those rules, and the host's own error answer, for a host that mounts the API with route()", async () => {
    const history = vi.fn(() => null);
    const projectDir = tempDir("hf-state-mounted-");
    const host = new Hono();
    host.onError((error, c) => c.json({ error: error.message }, 503));
    host.route(
      "/api",
      createStudioApi({
        listProjects: () => Promise.reject(new Error("no list")),
        resolveProject: (id: string) => (id === "demo" ? { id, dir: projectDir } : null),
        history,
      } as unknown as StudioApiAdapter),
    );

    await host.request("/api/projects/demo/selection", {
      method: "PUT",
      body: JSON.stringify({ selection: null }),
    });
    expect(history).not.toHaveBeenCalled();

    const failed = await host.request("/api/projects");
    expect([failed.status, await failed.json()]).toEqual([503, { error: "no list" }]);
  });

  it("keeps an idle tab's history free through a selection, and opens it for a real outside edit", async () => {
    const projectDir = tempDir("hf-state-probe-");
    writeFileSync(join(projectDir, "index.html"), '<div id="a"></div>');
    const historyRoot = tempDir("hf-state-probe-root-");
    const owner = await openProjectHistory({ projectDir, historyRoot });
    writeFileSync(join(projectDir, "index.html"), '<div id="a"></div><div id="b"></div>');
    await owner.claim({ kind: "person", name: "You" }, "Added b", ["index.html"]);
    await owner.close();
    const kept = createHeldHistory({ projectDir, historyRoot });
    cleanup.push(() => kept.close());
    const api = createStudioApi({
      listProjects: () => [],
      resolveProject: (id: string) => (id === "demo" ? { id, dir: projectDir } : null),
      history: () => kept.get(),
      historyState: () => kept.state(),
    } as unknown as StudioApiAdapter);
    const probe = () =>
      api.request("/projects/demo/file-mutations/probe-elements/index.html", {
        method: "POST",
        body: JSON.stringify({ targets: [{ id: "a" }] }),
      });

    expect((await probe()).status).toBe(200);
    kept.noteChange(join(projectDir, "index.html"));
    expect((await probe()).status).toBe(200);
    await new Promise((settle) => setTimeout(settle, 300));
    expect(await kept.state()).toMatchObject({ state: "free" });

    writeFileSync(join(projectDir, "index.html"), '<div id="a"></div><div id="c"></div>');
    kept.noteChange(join(projectDir, "index.html"));
    await vi.waitFor(async () => expect(await kept.state()).toMatchObject({ state: "open" }));
  });

  it("say why when the project's history cannot open, on every route", async () => {
    const projectDir = tempDir("hf-history-routes-busy-");
    writeFileSync(join(projectDir, "index.html"), "A");
    const historyRoot = tempDir("hf-history-routes-busy-root-");
    const owner = await openProjectHistory({ projectDir, historyRoot });
    cleanup.push(() => owner.close());
    const api = createStudioApi({
      listProjects: () => [],
      resolveProject: (id: string) => (id === "demo" ? { id, dir: projectDir } : null),
      history: () => openProjectHistory({ projectDir, historyRoot, ownerWaitMs: 0 }),
    } as unknown as StudioApiAdapter);
    const busy = {
      error: `This project's history is open in another process (pid ${process.pid}).`,
    };

    const claim = await api.request("/projects/demo/history/claim", {
      method: "POST",
      body: JSON.stringify({ label: "Color", paths: ["index.html"] }),
    });
    expect([claim.status, await claim.json()]).toEqual([409, busy]);
    const blob = await api.request(`/projects/demo/history/blob/${"0".repeat(64)}`);
    expect([blob.status, await blob.json()]).toEqual([409, busy]);
  });

  it("send Studio's edit to the process that owns the history, so it is the person's entry there", async () => {
    const { projectDir, owner, desktop, keys, api } = await ownedElsewhere();
    writeFileSync(join(projectDir, "index.html"), "B");

    const request = new Request("http://localhost/projects/demo/history/claim", {
      method: "POST",
      body: JSON.stringify({ label: "Color", paths: ["index.html"] }),
    });
    const start = Math.floor(Date.now() / 1000) * 1000 + 900;
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    cleanup.push(() => vi.useRealTimers());
    const read = request.arrayBuffer.bind(request);
    vi.spyOn(request, "arrayBuffer").mockImplementation(async () => {
      const body = await read();
      vi.setSystemTime(start + 29_200);
      return body;
    });
    const claim = await api.request(request);
    expect(claim.status).toBe(200);
    expect(Date.now()).toBe(start + 29_200);
    expect(keys.length).toBe(1);
    const key = studioClientKey()!;
    expect(studioLinkCodeState(keys[0], key)).toBe("valid");
    expect(studioLinkCodeState(keys[0], key, Date.now() + 30_000)).toBe("expired");
    expect(owner.list().at(-1)).toMatchObject({ label: "Color", who: { name: "You" } });
    expect(await (await desktop("/step", { direction: "back" })).json()).toMatchObject({
      ok: true,
    });
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe("A");
  });

  it("send the Studio key only to an owner that proves it runs for this user", async () => {
    const { projectDir, desktop, keys } = await ownedElsewhere(undefined, false);
    writeFileSync(join(projectDir, "index.html"), "B");

    await desktop("/claim", { label: "Color", paths: ["index.html"] });

    expect(keys).toEqual([undefined]);
  });

  it("trust the owner's address only when it is loopback and names the live owner", async () => {
    for (const said of [{ url: "http://example.com/history" }, { pid: process.pid + 1 }]) {
      const { historyRoot, ownerUrl, desktop } = await ownedElsewhere();
      const home = readdirSync(historyRoot).find((id) =>
        existsSync(join(historyRoot, id, "owner.pid")),
      )!;
      writeFileSync(
        join(historyRoot, home, "owner-url.json"),
        JSON.stringify({ pid: process.pid, url: ownerUrl, ...said }),
      );
      expect((await desktop("/claim", { label: "Color", paths: ["index.html"] })).status).toBe(409);
    }
  });

  it("answer the 409 with the reason when the owner takes the request and never replies", async () => {
    const silent = createServer(() => {});
    await new Promise<void>((listening) => silent.listen(0, "127.0.0.1", listening));
    cleanup.push(() => {
      silent.closeAllConnections();
      return new Promise((closed) => silent.close(closed));
    });
    const port = (silent.address() as AddressInfo).port;
    const { desktop } = await ownedElsewhere(`http://127.0.0.1:${port}/projects/demo/history`);
    const started = Date.now();

    const claim = await desktop("/claim", { label: "Color", paths: ["index.html"] });
    expect(claim.status).toBe(409);
    expect(Date.now() - started).toBeLessThan(9_000);
  }, 15_000);
});

/** A project whose history a served Studio API owns, and a second host (as Desktop) that finds it busy. */
async function ownedElsewhere(advertised?: string, proves = true) {
  const projectDir = tempDir("hf-history-owned-");
  writeFileSync(join(projectDir, "index.html"), "A");
  const historyRoot = tempDir("hf-history-owned-root-");
  let owner: ProjectHistory | null = null;
  const keys: (string | undefined)[] = [];
  const resolveProject = (id: string) => (id === "demo" ? { id, dir: projectDir } : null);
  const served = createStudioApi({
    listProjects: () => [],
    resolveProject,
    history: () => owner,
  } as unknown as StudioApiAdapter);
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const headers = req.headers as Record<string, string>;
    if (req.url === "/__hyperframes_config") {
      const config = { isHyperframes: true };
      const at = { address: req.socket.localAddress ?? "", port: req.socket.localPort ?? 0 };
      const proof = proves ? previewProof(headers[PREVIEW_NONCE_HEADER], at, config) : null;
      return void res.end(JSON.stringify({ ...config, ...(proof && { proof }) }));
    }
    keys.push(headers[STUDIO_KEY_HEADER]);
    const reply = await served.request(req.url ?? "/", { method: req.method, headers, body });
    res.writeHead(reply.status, Object.fromEntries(reply.headers));
    res.end(Buffer.from(await reply.arrayBuffer()));
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  cleanup.push(() => new Promise((closed) => server.close(closed)));
  const ownerUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/projects/demo/history`;
  owner = await openProjectHistory({ projectDir, historyRoot, ownerUrl: advertised ?? ownerUrl });
  cleanup.push(() => owner?.close());
  const api = createStudioApi({
    listProjects: () => [],
    resolveProject,
    history: () => openProjectHistory({ projectDir, historyRoot, ownerWaitMs: 0 }),
  } as unknown as StudioApiAdapter);
  const desktop = (path: string, body: object) =>
    api.request(`/projects/demo/history${path}`, { method: "POST", body: JSON.stringify(body) });
  return { projectDir, historyRoot, ownerUrl, owner, desktop, keys, api };
}

it("checkpoints pending writes without closing an agent window", async () => {
  const { projectDir, history, call } = await demoProject();
  const who = { kind: "agent", name: "test-agent" } as const;
  const window = await history.beginWindow(who, "Edit video");
  writeFileSync(join(projectDir, "index.html"), "B");
  const response = await call("/checkpoint", {});
  expect(response.status).toBe(200);
  const first = history.list().at(-1)!;
  expect(first.who).toEqual(who);
  expect(history.peek(first.id)?.["index.html"]).toBeTruthy();
  await call("/checkpoint", {});
  expect(history.list()).toHaveLength(1);
  writeFileSync(join(projectDir, "index.html"), "C");
  await window.close();
  expect(history.list()).toHaveLength(2);
  expect(history.list().at(-1)?.who).toEqual(who);
});

it("refuses an empty start restore with 409 and leaves files intact", async () => {
  const projectDir = tempDir("hf-history-empty-start-");
  const history = await openProjectHistory({
    projectDir,
    historyRoot: tempDir("hf-history-root-"),
  });
  cleanup.push(() => history.close());
  const call = apiFor(projectDir, history);
  writeFileSync(join(projectDir, "index.html"), "A");
  writeFileSync(join(projectDir, "notes.html"), "N");
  await history.checkpoint();
  const response = await call("/restore", { point: "start" });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: "Restoring this point would remove every file in this project, so nothing was changed.",
  });
  expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe("A");
  expect(readFileSync(join(projectDir, "notes.html"), "utf-8")).toBe("N");
});

describe("restore of named files", () => {
  async function twoFiles() {
    const demo = await demoProject();
    const at = (name: string) => join(demo.projectDir, name);
    const window = await demo.history.beginWindow({ kind: "agent", name: "Agent" }, "Round 1");
    writeFileSync(at("index.html"), "B");
    writeFileSync(at("notes.html"), "N");
    await window.close();
    writeFileSync(at("index.html"), "C");
    writeFileSync(at("notes.html"), "N2");
    const read = () => ["index.html", "notes.html"].map((name) => readFileSync(at(name), "utf-8"));
    return { ...demo, read, point: demo.history.list()[0]!.id };
  }

  it("restores only `paths` and says it can", async () => {
    const { call, read, point } = await twoFiles();
    expect(await (await call("")).json()).toMatchObject({ restoresPaths: true });
    const reply = await call("/restore", { point, paths: ["index.html"] });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toMatchObject({ restoredTo: point, restoredPaths: ["index.html"] });
    expect(read()).toEqual(["B", "N2"]);
  });

  it.each([[[]], ["index.html"], [["index.html", 1]], [[""]], [null]])(
    "answers 400 to paths %j and never restores everything",
    async (paths) => {
      const { call, read, point } = await twoFiles();
      expect((await call("/restore", { point, paths })).status).toBe(400);
      expect(read()).toEqual(["C", "N2"]);
    },
  );

  it("answers 409 with the reason when a file did not exist then", async () => {
    const { call, read } = await twoFiles();
    const reply = await call("/restore", { point: START, paths: ["index.html", "notes.html"] });
    expect(reply.status).toBe(409);
    expect((await reply.json()).error).toContain("notes.html did not exist at that point");
    expect(read()).toEqual(["C", "N2"]);
  });

  it("reaches the app that owns the history", async () => {
    const { projectDir, owner, desktop } = await ownedElsewhere();
    writeFileSync(join(projectDir, "index.html"), "B");
    writeFileSync(join(projectDir, "notes.html"), "N");
    await owner.checkpoint();
    const reply = await desktop("/restore", { point: START, paths: ["index.html"] });
    expect(reply.status).toBe(200);
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe("A");
    expect(readFileSync(join(projectDir, "notes.html"), "utf-8")).toBe("N");
  });
});
