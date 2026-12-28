import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createProjectsServer } from "./studioServer.js";
import { cleanupStudioServerRoot } from "./studioServerTestFixture.js";

let root: string;
let server: ReturnType<typeof createProjectsServer>;

function add(name: string) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), name);
  return dir;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hf-projects-"));
  add("First film");
  add("Second");
  server = createProjectsServer({ projectDir: root, historyRoot: join(root, ".history") });
});

afterEach(async () => cleanupStudioServerRoot(server, root));

it("lists direct projects without starting watchers and discovers new folders on refresh", async () => {
  add("nested/child");
  add("node_modules");
  mkdirSync(join(root, "empty"));
  symlinkSync(join(root, "Second"), join(root, "alias"), "junction");
  const list = async () => (await server.app.request("/api/projects")).json();
  const first = { id: "First film", title: "First film", dir: join(root, "First film") };
  const second = { id: "Second", title: "Second", dir: join(root, "Second") };
  expect(await list()).toEqual({ projects: [first, second] });
  expect(existsSync(join(first.dir, ".hyperframes"))).toBe(false);
  expect(existsSync(join(second.dir, ".hyperframes"))).toBe(false);
  const dir = add("Third");
  expect(await list()).toEqual({ projects: [first, second, { id: "Third", title: "Third", dir }] });
  for (const id of [
    "alias",
    "nested%2Fchild",
    "nested%5Cchild",
    "node_modules",
    "empty",
    "missing",
  ]) {
    expect((await server.app.request("/api/projects/" + id)).status).toBe(404);
  }
});

it("opens only the named child and keeps simultaneous file reads and render listings separate", async () => {
  const first = join(root, "First film");
  const second = join(root, "Second");
  const project = await server.app.request("/api/projects/First%20film");
  expect(await project.json()).toMatchObject({ id: "First film", dir: first });
  expect(existsSync(join(first, ".hyperframes"))).toBe(true);
  expect(existsSync(join(second, ".hyperframes"))).toBe(false);
  const read = async (id: string) =>
    (await server.app.request("/api/projects/" + id + "/files/index.html"))
      .json()
      .then((data) => data.content);
  expect(await Promise.all([read("First%20film"), read("Second"), read("First%20film")])).toEqual([
    "First film",
    "Second",
    "First film",
  ]);
  mkdirSync(join(first, "renders"));
  writeFileSync(join(first, "renders", "only-first.mp4"), "movie");
  const renders = async (id: string) =>
    (await server.app.request("/api/projects/" + id + "/renders")).text();
  expect(await renders("First%20film")).toContain("only-first.mp4");
  expect(await renders("Second")).not.toContain("only-first.mp4");
  expect((await server.app.request("/api/open-in-desktop")).status).toBe(404);
  expect((await server.app.request("/api/open-in-desktop?project=Second")).status).toBe(200);
});

it("refuses a project replaced by a directory link and starts no more watchers after close", async () => {
  const path = "/api/projects/Second";
  expect((await server.app.request(path)).status).toBe(200);
  rmSync(join(root, "Second"), { recursive: true });
  symlinkSync(join(root, "First film"), join(root, "Second"), "junction");
  expect((await server.app.request(path)).status).toBe(404);
  server.watcher.close();
  expect((await server.app.request("/api/projects/First%20film")).status).toBe(404);
  expect(existsSync(join(root, "First film", ".hyperframes"))).toBe(false);
});

it("requires the Studio key before listing or opening a project", async () => {
  const locked = createProjectsServer({ projectDir: root, studioKey: "key" });
  try {
    for (const route of ["/api/projects", "/api/projects/Second"]) {
      expect((await locked.app.request(route)).status).toBe(401);
    }
    expect(existsSync(join(root, "Second", ".hyperframes"))).toBe(false);
  } finally {
    await locked.shutdown();
  }
});
