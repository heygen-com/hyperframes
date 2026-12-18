import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELD_ELSEWHERE_MESSAGE, openProjectHistory } from "@hyperframes/studio-server/history";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createStudioServer, type StudioServer } from "./studioServer.js";

const lock = vi.hoisted(() => ({ refusal: null as Error | null }));
vi.mock("@hyperframes/studio-server", async (importOriginal) => {
  const original = await importOriginal<typeof import("@hyperframes/studio-server")>();
  return {
    ...original,
    openProjectHistory: (options: Parameters<typeof original.openProjectHistory>[0]) =>
      lock.refusal ? Promise.reject(lock.refusal) : original.openProjectHistory(options),
  };
});

const platform = process.platform;
let root: string;
let server: StudioServer;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hf-preview-history-held-"));
  writeFileSync(join(root, "index.html"), "A");
  server = createStudioServer({
    projectDir: root,
    projectName: "p",
    historyRoot: `${root}-history`,
  });
});

afterEach(async () => {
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
