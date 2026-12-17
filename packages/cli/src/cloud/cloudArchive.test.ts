import { existsSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AdmZip from "adm-zip";
import { expect, it, onTestFinished } from "vitest";
import { stagePublishFiles } from "../utils/publishProject.js";
import { ZIP_BUDGET_BYTES, zipWithinUploadLimit } from "./cloudArchive.js";

function project() {
  const dir = mkdtempSync(join(tmpdir(), "hf-large-zip-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "index.html"), "hello");
  const path = join(dir, "data.bin");
  writeFileSync(path, "start");
  truncateSync(path, ZIP_BUDGET_BYTES);
  return { files: stagePublishFiles(dir, 1024), path };
}

it("writes a readable zip to disk when the staged files together exceed the target", async () => {
  const { files } = project();
  const { archive, sizeBytes } = await zipWithinUploadLimit(files);
  if (!archive || !("path" in archive)) throw new Error("expected a file-backed archive");
  try {
    const zip = new AdmZip(archive.path);
    expect(archive.size).toBe(sizeBytes);
    expect(zip.readAsText("index.html")).toBe("hello");
    expect(zip.getEntry("data.bin")?.header.size).toBe(ZIP_BUDGET_BYTES);
  } finally {
    archive.cleanup();
  }
  expect(existsSync(archive.path)).toBe(false);
});

it("refuses to archive a file changed after staging", async () => {
  const { files, path } = project();
  truncateSync(path, 1);
  await expect(zipWithinUploadLimit(files)).rejects.toThrow("changed on disk");
});
