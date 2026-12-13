// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { registerThumbnailRoutes } from "./thumbnail.js";
import type { StudioApiAdapter } from "../types.js";

// A slow disk: the cache write waits until the test lets it through.
const disk = vi.hoisted(() => ({ reached: () => {}, release: Promise.resolve() }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const writeFile = async (...args: Parameters<typeof fs.writeFile>) => {
    if (String(args[0]).endsWith(".tmp")) {
      disk.reached();
      await disk.release;
    }
    return fs.writeFile(...args);
  };
  return { ...fs, default: { ...fs, writeFile }, writeFile };
});

const dir = mkdtempSync(join(tmpdir(), "hf-thumbnail-write-"));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("writes the cached thumbnail without holding the server thread", async () => {
  writeFileSync(join(dir, "index.html"), `<div data-width="640" data-height="360"></div>`);
  const app = new Hono();
  registerThumbnailRoutes(app, {
    resolveProject: async (id: string) => ({ id, dir }),
    generateThumbnail: async () => Buffer.from("thumb"),
  } as unknown as StudioApiAdapter);
  let finish = () => {};
  disk.release = new Promise((resolve) => (finish = resolve));
  const writing = new Promise<string>((resolve) => (disk.reached = () => resolve("writing")));

  const answer = Promise.resolve(
    app.request("http://localhost/projects/demo/thumbnail/index.html"),
  );

  // The write is still pending and this code runs: a synchronous write would answer first.
  expect(await Promise.race([writing, answer.then(() => "answered")])).toBe("writing");
  finish();
  expect((await answer).status).toBe(200);
  const cache = join(dir, ".thumbnails");
  const [file, ...rest] = readdirSync(cache);
  expect(rest).toEqual([]);
  expect(readFileSync(join(cache, file ?? ""), "utf8")).toBe("thumb");
});
