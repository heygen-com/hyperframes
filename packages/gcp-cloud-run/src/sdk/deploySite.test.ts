/**
 * `deploySite` unit tests — content-addressed siteId, existence
 * short-circuit, and the upload path over `FakeGcs`.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tar from "tar";
import { asStorage, FakeGcs } from "../__fixtures__/fakeGcs.js";
import { deploySite } from "./deploySite.js";

const tmpDirs: string[] = [];
function mkProject(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-site-"));
  tmpDirs.push(dir);
  writeFileSync(join(dir, "index.html"), content);
  return dir;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("deploySite", () => {
  it("uploads and returns a content-addressed handle", async () => {
    const gcs = new FakeGcs();
    const dir = mkProject("<html>v1</html>");
    const handle = await deploySite({ projectDir: dir, bucketName: "b", storage: asStorage(gcs) });
    expect(handle.uploaded).toBe(true);
    expect(handle.projectGcsUri).toBe(`gs://b/sites/${handle.siteId}/project.tar.gz`);
    expect(gcs.objects.has(handle.projectGcsUri)).toBe(true);
  });

  it("produces a stable siteId for identical content", async () => {
    const a = await deploySite({
      projectDir: mkProject("<html>same</html>"),
      bucketName: "b",
      storage: asStorage(new FakeGcs()),
    });
    const b = await deploySite({
      projectDir: mkProject("<html>same</html>"),
      bucketName: "b",
      storage: asStorage(new FakeGcs()),
    });
    expect(a.siteId).toBe(b.siteId);
  });

  it("produces different siteIds for different content", async () => {
    const a = await deploySite({
      projectDir: mkProject("<html>one</html>"),
      bucketName: "b",
      storage: asStorage(new FakeGcs()),
    });
    const b = await deploySite({
      projectDir: mkProject("<html>two</html>"),
      bucketName: "b",
      storage: asStorage(new FakeGcs()),
    });
    expect(a.siteId).not.toBe(b.siteId);
  });

  it("short-circuits the upload when the object already exists", async () => {
    const gcs = new FakeGcs();
    const dir = mkProject("<html>cache</html>");
    const first = await deploySite({ projectDir: dir, bucketName: "b", storage: asStorage(gcs) });
    expect(first.uploaded).toBe(true);

    const second = await deploySite({ projectDir: dir, bucketName: "b", storage: asStorage(gcs) });
    expect(second.uploaded).toBe(false);
    expect(second.siteId).toBe(first.siteId);
    // Only one upload op total.
    expect(gcs.ops.filter((o) => o.kind === "upload").length).toBe(1);
  });

  it("honours an explicit siteId override", async () => {
    const gcs = new FakeGcs();
    const handle = await deploySite({
      projectDir: mkProject("<html></html>"),
      bucketName: "b",
      siteId: "my-git-sha",
      storage: asStorage(gcs),
    });
    expect(handle.siteId).toBe("my-git-sha");
    expect(handle.projectGcsUri).toBe("gs://b/sites/my-git-sha/project.tar.gz");
  });

  it("packs a symlinked project, and its files linked in from outside only when included", async () => {
    const gcs = new FakeGcs();
    const scratch = mkdtempSync(join(tmpdir(), "hf-site-scratch-"));
    tmpDirs.push(scratch);
    const real = mkProject("<html>linked</html>");
    writeFileSync(join(scratch, "logo.txt"), "logo");
    symlinkSync(join(scratch, "logo.txt"), join(real, "logo.txt"));
    symlinkSync(real, join(scratch, "fx"));
    async function packed(includeOutsideFiles: boolean): Promise<string[]> {
      const handle = await deploySite({
        projectDir: join(scratch, "fx"),
        bucketName: "b",
        includeOutsideFiles,
        storage: asStorage(gcs),
      });
      const file = join(scratch, "uploaded.tar.gz");
      writeFileSync(file, gcs.objects.get(handle.projectGcsUri) ?? "");
      const entries: string[] = [];
      await tar.list({ file, onReadEntry: (entry) => entries.push(`${entry.type} ${entry.path}`) });
      return entries;
    }
    expect(await packed(false)).toEqual(["File index.html"]);
    expect(await packed(true)).toEqual(["File index.html", "File logo.txt"]);
  });

  describe("with bucketProjectId", () => {
    const site = (gcs: FakeGcs, bucketName = "b") =>
      deploySite({
        projectDir: mkProject("<html>owned</html>"),
        bucketName,
        bucketProjectId: "mine",
        storage: asStorage(gcs),
      });
    const touched = (gcs: FakeGcs) => gcs.ops.filter((o) => o.kind !== "listBuckets");

    it("uploads when the bucket is in that project", async () => {
      const gcs = new FakeGcs();
      gcs.bucketsByProject.set("mine", ["b-other", "b"]);
      expect((await site(gcs)).uploaded).toBe(true);
    });

    it("refuses before any read or upload when the bucket is not in that project", async () => {
      const gcs = new FakeGcs();
      gcs.bucketsByProject.set("mine", ["b-other"]);
      gcs.bucketsByProject.set("theirs", ["b"]);
      await expect(site(gcs)).rejects.toThrow('bucket "b" is not in project "mine"');
      expect(touched(gcs)).toEqual([]);
    });

    it("refuses when a bucket of that project only starts with the name", async () => {
      const gcs = new FakeGcs();
      gcs.bucketsByProject.set("mine", ["b-other"]);
      await expect(site(gcs, "b-")).rejects.toThrow("is not in project");
      expect(touched(gcs)).toEqual([]);
    });

    it("refuses when the project's buckets cannot be listed", async () => {
      const gcs = new FakeGcs();
      gcs.bucketsByProject.set("mine", ["b"]);
      gcs.listBucketsError = new Error("403 storage.buckets.list denied");
      await expect(site(gcs)).rejects.toThrow(/could not list the buckets of project "mine".*403/);
      expect(touched(gcs)).toEqual([]);
    });
  });
});
