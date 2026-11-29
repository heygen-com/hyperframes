import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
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
