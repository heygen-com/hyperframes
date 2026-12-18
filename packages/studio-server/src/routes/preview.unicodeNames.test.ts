// @vitest-environment node
import { afterEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStudioApi } from "../createStudioApi";
import type { StudioApiAdapter } from "../types";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A Mac names files in NFD; a page links them as typed (NFC). Windows and Linux match names exactly.
it.each([
  { case: "an NFD file from an NFC link", disk: "NFD" as const, link: "NFC" as const },
  { case: "an NFC file from an NFD link", disk: "NFC" as const, link: "NFD" as const },
])("previews $case, in a folder named in the other form too", async ({ disk, link }) => {
  const project = mkdtempSync(join(tmpdir(), "hf-preview-unicode-"));
  dirs.push(project);
  const index = join(project, "index.html");
  writeFileSync(index, `<html><body><div data-composition-id="only"></div></body></html>`);
  mkdirSync(join(project, "Música".normalize(disk)));
  writeFileSync(join(project, "Música".normalize(disk), "Canción.mp3".normalize(disk)), "song");
  const adapter: StudioApiAdapter = {
    listProjects: () => [],
    resolveProject: async (id) => ({ id, dir: project }),
    bundle: async () => readFileSync(index, "utf-8"),
    lint: async () => ({ findings: [] }),
    runtimeUrl: "/api/runtime.js",
    rendersDir: () => join(project, "renders"),
    startRender: () => ({ id: "job", status: "rendering", progress: 0, outputPath: "out.mp4" }),
  };
  const api = createStudioApi(adapter);
  const path = encodeURI(`${"Música".normalize(link)}/${"Canción.mp3".normalize(link)}`);
  const response = await api.request(`http://localhost/projects/demo/preview/${path}`);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("song");
  expect((await api.request("http://localhost/projects/demo/preview/Missing.mp3")).status).toBe(
    404,
  );
});
