import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const captureHook = vi.hoisted(() => ({
  onOpen: vi.fn(async (_html: string, _url: string): Promise<void> => undefined),
}));

vi.mock("../capture/captureCompositionFrame.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../capture/captureCompositionFrame.js")>()),
  openSettledCompositionPage: async (html: string, url: string) => {
    await captureHook.onOpen(html, url);
    throw new Error("stop after probing capture server");
  },
}));

import snapshotCommand, { captureSnapshots } from "./snapshot.js";

const roots: string[] = [];

function writeTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "hf-snapshot-single-test-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return root;
}

async function fetchStatus(baseUrl: string, pathname: string): Promise<number> {
  const res = await fetch(new URL(pathname, baseUrl), {
    headers: { "Sec-Fetch-Site": "same-origin" },
  });
  return res.status;
}

afterEach(() => {
  captureHook.onOpen.mockReset();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("single-file snapshot staging", () => {
  it("serves only files the page names in its own folder, leaving sibling and ancestor files unreachable", async () => {
    const root = writeTree({
      "index.html": `<html><body><div data-composition-id="main" data-duration="4">parent-page</div></body></html>`,
      "ancestor.png": "ancestor-bytes",
      "ancestor.html": "<html><body>ancestor-page</body></html>",
      "boards/plan.html": `<html><body><img src="used.png"><img src="../ancestor.png"></body></html>`,
      "boards/used.png": "used-bytes",
      "boards/sibling.png": "sibling-bytes",
      "boards/notes.txt": "unreferenced-note",
    });

    const statuses: Record<string, number> = {};
    let indexBody = "";
    captureHook.onOpen.mockImplementationOnce(async (_html, url) => {
      statuses.used = await fetchStatus(url, "/used.png");
      statuses.sibling = await fetchStatus(url, "/sibling.png");
      statuses.boardSibling = await fetchStatus(url, "/boards/sibling.png");
      statuses.notes = await fetchStatus(url, "/notes.txt");
      statuses.ancestor = await fetchStatus(url, "/ancestor.png");
      statuses.ancestorPage = await fetchStatus(url, "/ancestor.html");
      const indexRes = await fetch(new URL("/index.html", url), {
        headers: { "Sec-Fetch-Site": "same-origin" },
      });
      indexBody = await indexRes.text();
    });

    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warnings: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((...parts: unknown[]) => {
      warnings.push(parts.map(String).join(" "));
    });

    await expect(
      snapshotCommand.run?.({
        args: { dir: join(root, "boards/plan.html"), output: join(root, "out") },
      } as never),
    ).rejects.toBeDefined();

    expect(statuses).toEqual({
      used: 200,
      sibling: 404,
      boardSibling: 404,
      notes: 404,
      ancestor: 404,
      ancestorPage: 404,
    });
    expect(indexBody).not.toContain("parent-page");
    expect(warnings.join("\n")).toContain("../ancestor.png");
  });

  it("leaves unreferenced siblings unreachable when an index.html file is passed directly", async () => {
    const root = writeTree({
      "index.html": `<html><body><div data-composition-id="main" data-duration="4"><img src="used.png"></div></body></html>`,
      "used.png": "used-bytes",
      "sibling.png": "sibling-bytes",
    });

    const statuses: Record<string, number> = {};
    captureHook.onOpen.mockImplementationOnce(async (_html, url) => {
      statuses.used = await fetchStatus(url, "/used.png");
      statuses.sibling = await fetchStatus(url, "/sibling.png");
    });

    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(
      snapshotCommand.run?.({
        args: { dir: join(root, "index.html"), output: join(root, "out") },
      } as never),
    ).rejects.toBeDefined();

    expect(statuses).toEqual({ used: 200, sibling: 404 });
  });

  it("keeps the project shell for a mounted template scene while leaving unreferenced siblings unreachable", async () => {
    const root = writeTree({
      "index.html": `<!doctype html><html><head><link rel="stylesheet" href="theme.css"></head><body><div data-composition-id="main" data-duration="4"><div data-composition-id="scene" data-composition-src="compositions/scene.html" data-start="0" data-duration="4"></div></div></body></html>`,
      "theme.css": "body { color: white; }",
      "unnamed.png": "root-sibling",
      "compositions/scene.html": `<template id="scene-template"><div data-composition-id="scene"><img src="../assets/hero.png"></div></template>`,
      "assets/hero.png": "hero-bytes",
      "compositions/other.png": "scene-sibling",
    });

    const statuses: Record<string, number> = {};
    captureHook.onOpen.mockImplementationOnce(async (_html, url) => {
      statuses.theme = await fetchStatus(url, "/theme.css");
      statuses.hero = await fetchStatus(url, "/assets/hero.png");
      statuses.rootSibling = await fetchStatus(url, "/unnamed.png");
      statuses.sceneSibling = await fetchStatus(url, "/compositions/other.png");
    });

    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(
      snapshotCommand.run?.({
        args: { dir: join(root, "compositions/scene.html"), output: join(root, "out") },
      } as never),
    ).rejects.toBeDefined();

    expect(statuses).toEqual({
      theme: 200,
      hero: 200,
      rootSibling: 404,
      sceneSibling: 404,
    });
  });

  it("stages at the captureSnapshots boundary too when entryFile is passed directly", async () => {
    const root = writeTree({
      "index.html": "<html></html>",
      "boards/plan.html": `<html><body><img src="used.png"></body></html>`,
      "boards/used.png": "used-bytes",
      "boards/sibling.png": "sibling-bytes",
    });

    const statuses: Record<string, number> = {};
    captureHook.onOpen.mockImplementationOnce(async (_html, url) => {
      statuses.used = await fetchStatus(url, "/used.png");
      statuses.sibling = await fetchStatus(url, "/sibling.png");
      statuses.boardSibling = await fetchStatus(url, "/boards/sibling.png");
    });

    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(
      captureSnapshots(root, {
        entryFile: join(root, "boards/plan.html"),
        outputDir: join(root, "out"),
        record: false,
      }),
    ).rejects.toThrow("stop after probing capture server");

    expect(statuses).toEqual({ used: 200, sibling: 404, boardSibling: 404 });
    expect(existsSync(join(root, "boards/sibling.png"))).toBe(true);
  });

  it("keeps serving project files when the project folder itself is passed", async () => {
    const root = writeTree({
      "index.html": `<html><body><div data-composition-id="main" data-duration="4"></div></body></html>`,
      "dynamic.png": "loaded-by-script",
    });

    let status = 0;
    captureHook.onOpen.mockImplementationOnce(async (_html, url) => {
      status = await fetchStatus(url, "/dynamic.png");
    });

    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(
      snapshotCommand.run?.({
        args: { dir: root, output: join(root, "out") },
      } as never),
    ).rejects.toBeDefined();

    expect(status).toBe(200);
  });
});
