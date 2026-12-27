import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCommand } from "citty";
import addCommand, { runAdd } from "../commands/add.js";
import { fetchRemoteTemplate } from "../templates/remote.js";
import { DEFAULT_REGISTRY_URL } from "./remote.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hf-install-"));
  vi.stubEnv("HYPERFRAMES_CACHE_DIR", root);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function registry(updated: boolean, unavailable?: string) {
  const items = [
    { name: "map", type: "hyperframes:block" },
    { name: "film", type: "hyperframes:example" },
    { name: "pin", type: "hyperframes:block" },
  ];
  const html = (name: string, target: string) => ({
    path: name,
    target,
    type: "hyperframes:composition",
  });
  const atlas = { path: "atlas.js", target: "compositions/atlas.js", type: "hyperframes:asset" };
  const meta = {
    title: "Test",
    description: "Test",
    dimensions: { width: 640, height: 360 },
    duration: 4,
  };
  const responses: Record<string, string | object> = {
    "registry.json": { name: "test", homepage: "https://example.com", items },
    "examples/film/registry-item.json": {
      ...meta,
      ...items[1],
      registryDependencies: ["map"],
      files: [html("index.html", "index.html")],
    },
    "blocks/map/registry-item.json": {
      ...meta,
      ...items[0],
      files: [html("map.html", "compositions/map.html"), ...(updated ? [atlas] : [])],
    },
    "blocks/pin/registry-item.json": {
      ...meta,
      ...items[2],
      tags: updated ? ["map"] : ["map", "location"],
      files: [html("pin.html", "compositions/pin.html")],
    },
    "blocks/pin/pin.html": "<div></div>",
    "blocks/map/map.html": updated ? '<script src="atlas.js"></script>' : "<div></div>",
    "examples/film/index.html": "<div></div>",
  };
  if (updated) responses["blocks/map/atlas.js"] = "const atlas = {};";
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = String(input);
    if (!url.startsWith(DEFAULT_REGISTRY_URL + "/")) throw new Error("unexpected registry");
    const path = url.slice(DEFAULT_REGISTRY_URL.length + 1);
    if (path === unavailable) {
      unavailable = undefined;
      return new Response("", { status: 503 });
    }
    if (!Object.hasOwn(responses, path)) throw new Error("unexpected fixture request");
    const body = responses[path];
    return typeof body === "string" ? new Response(body) : Response.json(body);
  });
}

async function addMap() {
  const projectDir = mkdtempSync(join(root, "project-"));
  await runAdd({ name: "map", projectDir, skipClipboard: true });
  return projectDir;
}

async function prime() {
  registry(false);
  const first = await addMap();
  expect(existsSync(join(first, "compositions/atlas.js"))).toBe(false);
  expect(readdirSync(join(root, "registry"))).toHaveLength(2);
}

it.each(["add", "example dependency"])(
  "installs a newly required file from a cached block through %s",
  async (mode) => {
    await prime();
    registry(true);
    const project = mode === "add" ? await addMap() : mkdtempSync(join(root, "example-"));
    if (mode !== "add") await fetchRemoteTemplate("film", project);
    expect(readFileSync(join(project, "compositions/map.html"), "utf8")).toContain("atlas.js");
    expect(readFileSync(join(project, "compositions/atlas.js"), "utf8")).toBe("const atlas = {};");
  },
);

it.each(["registry.json", "blocks/map/registry-item.json"])(
  "stops before writing when a cached %s cannot be refreshed",
  async (path) => {
    await prime();
    registry(true, path);
    const projectDir = mkdtempSync(join(root, "next-"));
    await expect(runAdd({ name: "map", projectDir, skipClipboard: true })).rejects.toThrow(/503/);
    expect(existsSync(join(projectDir, "compositions/map.html"))).toBe(false);
  },
);

it("does not install blocks with a matching tag when the requested block fails to refresh", async () => {
  await prime();
  registry(true, "blocks/map/registry-item.json");
  const projectDir = mkdtempSync(join(root, "tag-"));
  const run = runCommand(addCommand, {
    rawArgs: ["map", "--dir", projectDir, "--no-clipboard", "--json"],
  });
  await expect(run).rejects.toMatchObject({ result: { exitCode: 1 } });
  expect(existsSync(join(projectDir, "compositions"))).toBe(false);
});

it("does not select a removed tag from cache if the block becomes available again", async () => {
  registry(false);
  await runAdd({ name: "pin", projectDir: mkdtempSync(join(root, "first-")), skipClipboard: true });
  registry(true, "blocks/pin/registry-item.json");
  const projectDir = mkdtempSync(join(root, "next-"));
  const run = runCommand(addCommand, {
    rawArgs: ["location", "--dir", projectDir, "--no-clipboard", "--json"],
  });
  await expect(run).rejects.toMatchObject({ result: { exitCode: 1 } });
  expect(existsSync(join(projectDir, "compositions"))).toBe(false);
});

it("does not report a partial tag install when a timeout stops the search", async () => {
  registry(false);
  const serve = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string) => {
    if (String(url).endsWith("/blocks/map/registry-item.json"))
      throw new DOMException("Timed out", "TimeoutError");
    return serve(url);
  });
  const projectDir = mkdtempSync(join(root, "timeout-"));
  const run = runCommand(addCommand, {
    rawArgs: ["location", "--dir", projectDir, "--no-clipboard", "--json"],
  });
  await expect(run).rejects.toMatchObject({ result: { exitCode: 1 } });
  expect(existsSync(join(projectDir, "compositions"))).toBe(false);
});
