import fs, { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeCaptureFileSync } from "../capture/captureFile.js";
import { rememberSavedFile } from "./savedThisRun.js";
import { serveStaticProjectHtml, type StaticProjectServer } from "./staticProjectServer.js";

let project: string;
let server: StaticProjectServer;

beforeEach(async () => {
  project = mkdtempSync(join(tmpdir(), "hf-saved-"));
  mkdirSync(join(project, "out"));
  writeFileSync(join(project, "asset.png"), "the project's own picture");
  server = await serveStaticProjectHtml(project, "<html></html>");
});

afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await server.close();
  rmSync(project, { recursive: true, force: true });
});

const status = async (path: string, init?: RequestInit) =>
  (await fetch(new URL(path, server.url), init)).status;

it("never serves a picture this run saved into the project", async () => {
  expect(await status("out/frame-00.png")).toBe(404);
  writeCaptureFileSync(join(project, "out", "frame-00.png"), "frame");
  expect(await status("out/frame-00.png")).toBe(404);
  const headers = { "Sec-Fetch-Site": "same-origin" };
  expect(await status("out/frame-00.png?hf-proxy=alpha", { headers })).toBe(404);
  expect(await status("out/frame-00.png", { headers: { Range: "bytes=0-1" } })).toBe(404);
});

it("refuses the picture under any other name for the same file", async () => {
  const frame = join(project, "out", "frame-00.png");
  writeCaptureFileSync(frame, "frame");
  linkSync(frame, join(project, "hard.png"));
  expect(await status("hard.png")).toBe(404);
  if (process.platform === "win32") return;
  symlinkSync(join(project, "out"), join(project, "alias"));
  expect(await status("alias/frame-00.png")).toBe(404);
});

it("stops serving an asset once this run saves its picture over it", async () => {
  expect(await status("asset.png")).toBe(200);
  writeCaptureFileSync(join(project, "asset.png"), "frame");
  expect(await status("asset.png")).toBe(404);
});

it("keeps serving every file this run did not save", async () => {
  writeCaptureFileSync(join(project, "out", "frame-00.png"), "frame");
  writeFileSync(join(project, "out", "made-elsewhere.png"), "another program's picture");
  expect(await status("asset.png")).toBe(200);
  expect(await status("out/made-elsewhere.png")).toBe(200);
});

it("serves a file another program puts where this run saved one", async () => {
  const frame = join(project, "out", "frame-00.png");
  writeCaptureFileSync(frame, "frame");
  rememberSavedFile(join(project, "missing.png"));
  rmSync(frame);
  writeFileSync(join(project, "missing.png"), "new");
  writeFileSync(frame, "another program's picture");
  expect(await status("missing.png")).toBe(200);
  expect(await status("out/frame-00.png")).toBe(200);
});

it("serves the file it checked when this run saves over it during the request", async () => {
  writeFileSync(join(project, "asset.jpg"), "the project's own picture");
  writeCaptureFileSync(join(project, "out", "frame-00.png"), "frame");
  const open = fs.createReadStream;
  let refusal: unknown;
  const opened = vi.spyOn(fs, "createReadStream").mockImplementation((...args) => {
    try {
      writeCaptureFileSync(join(project, "asset.jpg"), "this run's own frame");
    } catch (error) {
      refusal = error;
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  const response = await fetch(new URL("asset.jpg", server.url));
  expect(await response.text()).toBe("the project's own picture");
  expect(opened).toHaveBeenCalledTimes(1);
  // Windows may refuse to replace a file while it is open; then the project's own picture stays.
  if (process.platform !== "win32") expect(refusal).toBeUndefined();
  expect(await status("asset.jpg")).toBe(refusal ? 200 : 404);
});

const cannotLookUp = () => {
  throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
};

it("answers, without serving it, a file it cannot look up", async () => {
  writeCaptureFileSync(join(project, "out", "frame-00.png"), "frame");
  vi.spyOn(fs, "statSync").mockImplementation(cannotLookUp);
  vi.spyOn(fs, "fstatSync").mockImplementation(cannotLookUp);
  syncBuiltinESMExports();
  expect(await status("asset.png")).toBe(404);
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  expect(await status("asset.png")).toBe(200);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "answers for a file it may not open",
  async () => {
    fs.chmodSync(join(project, "asset.png"), 0o000);
    expect(await status("asset.png")).toBe(500);
    expect(await status("index.html")).toBe(200);
  },
);

it("refuses a picture it saved but could not look up", async () => {
  vi.spyOn(fs, "statSync").mockImplementation(cannotLookUp);
  syncBuiltinESMExports();
  writeCaptureFileSync(join(project, "asset.png"), "frame");
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  expect(await status("asset.png")).toBe(404);
});

it("answers a folder as a missing file", async () => {
  expect(await status("out")).toBe(404);
});

it("closes every handle it opened, streamed or not", async () => {
  writeFileSync(join(project, "page.html"), "<p>page</p>");
  writeFileSync(join(project, "empty.txt"), "");
  writeFileSync(join(project, "words.txt"), "words");
  writeCaptureFileSync(join(project, "frame.png"), "frame");
  const open = fs.openSync;
  const handles: number[] = [];
  vi.spyOn(fs, "openSync").mockImplementation((...args) => {
    const handle = open(...args);
    handles.push(handle);
    return handle;
  });
  const close = vi.spyOn(fs, "closeSync");
  const streamed = vi.spyOn(fs, "createReadStream");
  syncBuiltinESMExports();
  expect(await status("words.txt", { headers: { Range: "bytes=9-" } })).toBe(416);
  expect(await status("empty.txt")).toBe(200);
  expect(await status("out")).toBe(404);
  expect(await status("page.html", { headers: { "Sec-Fetch-Site": "cross-site" } })).toBe(200);
  expect(await (await fetch(new URL("words.txt", server.url))).text()).toBe("words");
  expect(await status("frame.png")).toBe(404);
  expect(handles.length).toBeGreaterThanOrEqual(5);
  const streams = streamed.mock.results.map((result) => result.value as fs.ReadStream);
  expect(streams).toHaveLength(1);
  await expect.poll(() => streams.every((stream) => stream.closed)).toBe(true);
  const byStream = streamed.mock.calls.map(([, options]) => (options as { fd: number }).fd);
  const closed = close.mock.calls.map(([handle]) => handle);
  expect([...closed, ...byStream].sort()).toEqual([...handles].sort());
});
