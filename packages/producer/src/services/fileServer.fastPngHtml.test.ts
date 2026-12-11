import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const fsSpies = vi.hoisted(() => ({
  createReadStreamCalls: 0,
  readFileCalls: 0,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    createReadStream: (...args: Parameters<typeof actual.createReadStream>) => {
      fsSpies.createReadStreamCalls += 1;
      return actual.createReadStream(...args);
    },
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      fsSpies.readFileCalls += 1;
      return (actual.readFile as (...a: unknown[]) => unknown)(...args);
    },
  };
});

import { createFileServer, type FileServerHandle } from "./fileServer.js";

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i] ?? 0;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: number[]): Buffer {
  const body = Buffer.from(data);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "ascii"), body])), 0);
  return Buffer.concat([head, body, crc]);
}

function minimalUntaggedPng(): Buffer {
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]),
    pngChunk("IDAT", [0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]),
    pngChunk("IEND", []),
  ]);
}

describe("fileServer PNG single-read and HTML response caching", () => {
  const dirs: string[] = [];
  const servers: FileServerHandle[] = [];

  afterEach(() => {
    fsSpies.createReadStreamCalls = 0;
    fsSpies.readFileCalls = 0;
    for (const server of servers.splice(0)) server.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("serves untagged PNGs (200, 206 Range, 416, HEAD) without a second createReadStream pass", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-fs-png-"));
    dirs.push(dir);
    const png = minimalUntaggedPng();
    writeFileSync(join(dir, "frame.png"), png);
    writeFileSync(join(dir, "index.html"), "<html><head></head><body>ok</body></html>");

    const server = await createFileServer({
      projectDir: dir,
      headScripts: [],
      bodyScripts: [],
      preHeadScripts: [],
    });
    servers.push(server);

    const full = await fetch(`${server.url}/frame.png`);
    expect(full.status).toBe(200);
    expect(full.headers.get("accept-ranges")).toBe("bytes");
    expect(Buffer.from(await full.arrayBuffer()).equals(png)).toBe(true);

    const partial = await fetch(`${server.url}/frame.png`, { headers: { Range: "bytes=0-7" } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toBe(`bytes 0-7/${png.length}`);
    expect(Buffer.from(await partial.arrayBuffer()).equals(png.subarray(0, 8))).toBe(true);

    const badRange = await fetch(`${server.url}/frame.png`, { headers: { Range: "bytes=99999-" } });
    expect(badRange.status).toBe(416);

    const head = await fetch(`${server.url}/frame.png`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(png.length));

    expect(fsSpies.createReadStreamCalls).toBe(0);
  });

  it("caches injected index.html across workers and invalidates on addPreHeadScript", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-fs-html-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "index.html"),
      "<!doctype html><html><head></head><body>hi</body></html>",
    );

    const server = await createFileServer({
      projectDir: dir,
      headScripts: [],
      bodyScripts: [],
      preHeadScripts: [],
    });
    servers.push(server);

    const bodies = await Promise.all(
      Array.from({ length: 4 }, () => fetch(`${server.url}/index.html`).then((r) => r.text())),
    );
    expect(new Set(bodies).size).toBe(1);
    const readsAfterWarm = fsSpies.readFileCalls;
    // After warm, four more requests hit the cache without any disk read.
    for (let i = 0; i < 4; i += 1) {
      const text = await fetch(`${server.url}/index.html`).then((r) => r.text());
      expect(text).toBe(bodies[0]);
    }
    expect(fsSpies.readFileCalls).toBe(readsAfterWarm);

    server.addPreHeadScript("window.__marker = 42;");
    const updated = await fetch(`${server.url}/index.html`).then((r) => r.text());
    expect(updated).toContain("window.__marker = 42;");
    expect(fsSpies.readFileCalls).toBe(readsAfterWarm + 1);
  });
});
