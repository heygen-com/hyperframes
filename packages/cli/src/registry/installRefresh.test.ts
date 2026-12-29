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
      tags: ["places"],
      files: [html("map.html", "compositions/map.html"), ...(updated ? [atlas] : [])],
    },
    "blocks/pin/registry-item.json": {
      ...meta,
      ...items[2],
      tags: updated ? ["map", "places"] : ["map", "location", "places"],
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
  interrupt("blocks/map/registry-item.json", () => {
    throw new DOMException("Timed out", "TimeoutError");
  });
  const projectDir = mkdtempSync(join(root, "timeout-"));
  const run = runCommand(addCommand, {
    rawArgs: ["location", "--dir", projectDir, "--no-clipboard", "--json"],
  });
  await expect(run).rejects.toMatchObject({ result: { exitCode: 1 } });
  expect(existsSync(join(projectDir, "compositions"))).toBe(false);
});

function interrupt(path: string, fail: () => Response | undefined) {
  const serve = globalThis.fetch;
  vi.stubGlobal("fetch", (url: string) => {
    if (String(url).endsWith("/" + path)) {
      const failure = fail();
      if (failure) return Promise.resolve(failure);
    }
    return serve(url);
  });
}

it.each(["registry.json", "blocks/map/registry-item.json"])(
  "retries a single reset while refreshing %s",
  async (path) => {
    await prime();
    registry(true);
    let requests = 0;
    interrupt(path, () => {
      if (++requests === 1) throw new Error("read ECONNRESET");
      return undefined;
    });
    const project = await addMap();
    expect(readFileSync(join(project, "compositions/atlas.js"), "utf8")).toBe("const atlas = {};");
    expect(requests).toBe(2);
  },
);

it.each(["reset", "503"])("does not install only part of a tag after a %s", async (reason) => {
  await prime();
  registry(true);
  let requests = 0;
  interrupt("blocks/map/registry-item.json", () => {
    requests++;
    if (reason === "reset") throw new Error("read ECONNRESET");
    return new Response("", { status: 503 });
  });
  const dir = mkdtempSync(join(root, "places-"));
  const run = runCommand(addCommand, {
    rawArgs: ["places", "--dir", dir, "--no-clipboard", "--json"],
  });
  await expect(run).rejects.toMatchObject({ result: { exitCode: 1 } });
  expect(requests).toBe(reason === "reset" ? 3 : 1);
  expect(existsSync(join(dir, "compositions"))).toBe(false);
});

it("recovers the complete tag when a manifest body is interrupted once", async () => {
  registry(true);
  let requests = 0;
  interrupt("blocks/map/registry-item.json", () => {
    if (++requests > 1) return undefined;
    const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new TypeError("terminated", { cause }));
        },
      }),
    );
  });
  const dir = mkdtempSync(join(root, "body-"));
  await runCommand(addCommand, { rawArgs: ["places", "--dir", dir, "--no-clipboard", "--json"] });
  expect(readdirSync(join(dir, "compositions")).sort()).toEqual([
    "atlas.js",
    "map.html",
    "pin.html",
  ]);
});

it.each([404, "invalid", "malformed"])(
  "still installs available tag matches alongside a %s manifest",
  async (failure) => {
    registry(true);
    interrupt("blocks/map/registry-item.json", () =>
      failure === 404
        ? new Response("", { status: 404 })
        : new Response(failure === "invalid" ? "{}" : "{"),
    );
    const dir = mkdtempSync(join(root, "skip-"));
    await runCommand(addCommand, { rawArgs: ["places", "--dir", dir, "--no-clipboard", "--json"] });
    expect(readdirSync(join(dir, "compositions"))).toEqual(["pin.html"]);
  },
);
