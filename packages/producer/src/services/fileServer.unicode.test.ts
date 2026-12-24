import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFileServer } from "./fileServer.js";

const projects: string[] = [];
afterEach(() => {
  for (const dir of projects.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A Mac names files in NFD; a page links them as typed (NFC). Windows and Linux match names exactly.
it.each([
  { case: "an NFD file from an NFC link", disk: "NFD" as const, link: "NFC" as const },
  { case: "an NFC file from an NFD link", disk: "NFC" as const, link: "NFD" as const },
])("serves $case, in a folder named in the other form too", async ({ disk, link }) => {
  const projectDir = mkdtempSync(join(tmpdir(), "hf-file-server-unicode-"));
  projects.push(projectDir);
  writeFileSync(join(projectDir, "index.html"), "<!doctype html><html></html>");
  mkdirSync(join(projectDir, "Música".normalize(disk)));
  writeFileSync(join(projectDir, "Música".normalize(disk), "Canción.mp3".normalize(disk)), "song");
  const server = await createFileServer({
    projectDir,
    preHeadScripts: [],
    headScripts: [],
    bodyScripts: [],
  });
  try {
    const path = encodeURI(`/${"Música".normalize(link)}/${"Canción.mp3".normalize(link)}`);
    const response = await fetch(`${server.url}${path}`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("song");
    expect((await fetch(`${server.url}/Missing.mp3`)).status).toBe(404);
  } finally {
    server.close();
  }
});

// fails without the fix: with names off, both lines named the link and the file it leads to.
it.each([
  [undefined, /^\[FileServer\] .*linked\.mjs.*tool\.mjs/, "/linked.mjs"],
  [false, /^\[FileServer\] Left a project file out of the render$/, "a project file"],
])(
  "with file names in errors %j, warns once about a refused outside link, not again on the other-form pass",
  async (fileNamesInErrors, leftOut, missing) => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-file-server-unicode-refused-"));
    const outside = mkdtempSync(join(tmpdir(), "hf-file-server-unicode-outside-"));
    projects.push(projectDir, outside);
    writeFileSync(join(projectDir, "index.html"), "<!doctype html><html></html>");
    writeFileSync(join(outside, "tool.mjs"), "export const OUTSIDE = 1;");
    symlinkSync(join(outside, "tool.mjs"), join(projectDir, "linked.mjs"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const server = await createFileServer({
      projectDir,
      preHeadScripts: [],
      headScripts: [],
      bodyScripts: [],
      allowOutsideProjectAssets: true,
      fileNamesInErrors,
    });
    try {
      expect((await fetch(`${server.url}/linked.mjs`)).status).toBe(404);
      expect(warn.mock.calls).toEqual([
        [expect.stringMatching(leftOut)],
        [`[FileServer] 404 Not Found: ${missing}`],
      ]);
    } finally {
      server.close();
      warn.mockRestore();
    }
  },
);
