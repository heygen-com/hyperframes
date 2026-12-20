import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELD_ELSEWHERE_MESSAGE, openProjectHistory } from "@hyperframes/studio-server/history";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createStudioServer, type StudioServer } from "./studioServer.js";

const lock = vi.hoisted(() => ({ refusal: null as Error | null, opens: 0 }));
vi.mock("@hyperframes/studio-server", async (importOriginal) => {
  const original = await importOriginal<typeof import("@hyperframes/studio-server")>();
  return {
    ...original,
    openProjectHistory: (options: Parameters<typeof original.openProjectHistory>[0]) => {
      lock.opens += 1;
      return lock.refusal ? Promise.reject(lock.refusal) : original.openProjectHistory(options);
    },
  };
});

const platform = process.platform;
let root: string;
let server: StudioServer;

beforeEach(() => {
  lock.opens = 0;
  root = mkdtempSync(join(tmpdir(), "hf-preview-history-held-"));
  writeFileSync(join(root, "index.html"), "A");
  server = createStudioServer({
    projectDir: root,
    projectName: "p",
    historyRoot: `${root}-history`,
  });
});

afterEach(async () => {
  vi.useRealTimers();
  lock.refusal = null;
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  server.watcher.close();
  await server.shutdown();
  rmSync(root, { recursive: true, force: true });
  rmSync(`${root}-history`, { recursive: true, force: true });
});

const list = () => server.app.request("http://localhost/api/projects/p/history");
const undo = () =>
  server.app.request("http://localhost/api/projects/p/history/step", {
    method: "POST",
    body: JSON.stringify({ direction: "back" }),
  });

it("refuses undo with the reason while another process holds the history, and undoes once it is free", async () => {
  const other = await openProjectHistory({ projectDir: root, historyRoot: `${root}-history` });
  writeFileSync(join(root, "index.html"), "B");
  const claimed = await other.claim({ kind: "person", name: "You" }, "Moved Title", ["index.html"]);
  expect(claimed).not.toBeNull();

  const refused = await undo();
  expect([refused.status, await refused.json()]).toEqual([
    409,
    { error: HELD_ELSEWHERE_MESSAGE, heldElsewhere: true },
  ]);
  expect((await list()).status).toBe(404);

  await other.close();
  expect(await (await undo()).json()).toMatchObject({ ok: true });
  expect(readFileSync(join(root, "index.html"), "utf-8")).toBe("A");
}, 15_000);

it("tries again after Windows refuses a lock file the last holder is still deleting", async () => {
  const other = await openProjectHistory({ projectDir: root, historyRoot: `${root}-history` });
  expect((await undo()).status).toBe(409);
  await other.close();

  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  lock.refusal = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
  expect((await undo()).status).toBe(409);
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  lock.refusal = null;

  expect((await undo()).status).toBe(200);
}, 15_000);

it("asks the lock who holds it twice a minute, not on every request, and at once when it is free", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const other = await openProjectHistory({ projectDir: root, historyRoot: `${root}-history` });
  await list();
  await list();
  expect(lock.opens).toBe(1);

  vi.advanceTimersByTime(30_000);
  expect((await list()).status).toBe(404);
  expect(lock.opens).toBe(2);

  await other.close();
  expect((await list()).status).toBe(200);
}, 15_000);

it("answers held and then free from the state route without opening the history", async () => {
  const state = async () =>
    (await server.app.request("http://localhost/api/projects/p/history/state")).json();
  const other = await openProjectHistory({ projectDir: root, historyRoot: `${root}-history` });
  expect(await state()).toEqual({ state: "held" });
  expect(lock.opens).toBe(0);
  await other.close();
  expect(await state()).toMatchObject({ state: "free" });
  expect(lock.opens).toBe(0);

  expect((await undo()).status).toBe(200);
  expect(lock.opens).toBe(1);
}, 15_000);

it("still opens the history on the plain history read, which other apps rely on", async () => {
  expect((await list()).status).toBe(200);
  expect(lock.opens).toBe(1);
}, 15_000);

it.skipIf(platform === "win32")(
  "prints no control or direction character of a folder's name when its history cannot open",
  async () => {
    const named = join(root, "film\u001b[2J\u009b31m\u202egnp");
    mkdirSync(join(named, ".hyperframes"), { recursive: true });
    writeFileSync(join(named, "index.html"), "A");
    writeFileSync(join(named, ".hyperframes", "history-id"), "not an id");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const opened = createStudioServer({
      projectDir: named,
      projectName: "p",
      historyRoot: `${root}-history`,
    });
    try {
      await opened.app.request("http://localhost/api/projects/p/history");
      const lines = warn.mock.calls.map((call) => call.join(" "));
      expect(lines.join()).toContain("history is off for film\\x1b[2J\\x9b31m\\u202egnp: ");
      expect(lines.filter((line) => /[\p{Cc}\u2028-\u202e\u2066-\u2069]/u.test(line))).toEqual([]);
    } finally {
      warn.mockRestore();
      opened.watcher.close();
      await opened.shutdown();
    }
  },
);
