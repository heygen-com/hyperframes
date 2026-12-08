// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { realFilePath } from "./safePath";
import {
  affectsPreview,
  previewAffected,
  recordPreviewBuilt,
  recordPreviewRead,
} from "./previewReads";

vi.mock("./safePath", async (importOriginal) => {
  const real = await importOriginal<typeof import("./safePath")>();
  return { ...real, realFilePath: vi.fn(real.realFilePath) };
});

const CHANGED = 5_000;
let root = "";
afterEach(() => rmSync(root, { recursive: true, force: true }));

// fails without the fix: each changed file resolved the project's real folder twice, so a batch of thousands held a
// host's main thread for seconds where that folder is slow to resolve (a synced Windows drive).
it("a batch of thousands of changed files resolves the project's real folder once", () => {
  const projectDir = (root = mkdtempSync(join(tmpdir(), "preview-affected-")));
  writeFileSync(join(projectDir, "index.html"), "<img src='clip.png'>");
  recordPreviewRead(projectDir, "clip.png");
  recordPreviewBuilt(projectDir);
  const changed = Array.from({ length: CHANGED }, (_, i) => `renders/frame-${i}.png`).concat(
    "clip.png",
  );
  vi.mocked(realFilePath).mockClear();

  expect(previewAffected(projectDir, changed)).toEqual(["clip.png"]);
  expect(vi.mocked(realFilePath)).toHaveBeenCalledTimes(1);
});

it("before the preview was built every change counts, as affectsPreview says one at a time", () => {
  const projectDir = (root = mkdtempSync(join(tmpdir(), "preview-affected-")));
  expect(previewAffected(projectDir, ["a.png", "b/c.css"])).toEqual(["a.png", "b/c.css"]);
  expect(affectsPreview(projectDir, "a.png")).toBe(true);
});
