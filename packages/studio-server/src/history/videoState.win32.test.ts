import { beforeEach, expect, it, vi } from "vitest";

// Windows path rules on any host, and a disk that records every path it is asked about.
const disk = vi.hoisted(() => ({
  files: new Map<string, string>(),
  touched: [] as string[],
}));
vi.mock("node:path", async () => {
  const path = await vi.importActual<typeof import("node:path")>("node:path");
  return { ...path.win32, default: path.win32 };
});
const look = (path: string) => {
  disk.touched.push(path);
  const text = disk.files.get(path);
  if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  return text;
};
const folder = (path: string) => (disk.touched.push(path), { ino: 7, birthtimeMs: 1, dev: 1 });
vi.mock("node:fs/promises", async () => {
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const overrides = {
    readFile: async (path: string) => look(path),
    stat: async (path: string) => folder(path),
    realpath: async (path: string) => (disk.touched.push(path), path),
  };
  return { ...fs, ...overrides, default: { ...fs, ...overrides } };
});
vi.mock("node:fs", async () => {
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  const overrides = { readFileSync: look };
  return { ...fs, ...overrides, default: { ...fs, ...overrides } };
});
vi.mock("../helpers/safePath.js", () => ({ realFilePath: (path: string) => path }));
vi.mock("../helpers/projectDisk.js", async () => {
  const { win32 } = await vi.importActual<typeof import("node:path")>("node:path");
  return { pinProjectRecordOff: async (...parts: string[]) => win32.join(...parts) };
});
vi.mock("../helpers/projectSignature.js", () => ({
  listProjectFilesAsync: async () => [
    { path: "footage.mp4", size: 3 * 1024 ** 2, mtimeMs: 5, ctimeMs: 6 },
  ],
}));
vi.mock("./blobStore.js", () => ({ hashFile: async () => "read in full" }));

const { beginArtifactCapture } = await import("./videoState.js");

const PROJECT = "C:\\project";
const ROOT = "C:\\cache\\history";
const ID = "11111111-2222-4333-8444-555555555555";
const HERE = `${ROOT}\\${ID}`;
const footageStat = `${3 * 1024 ** 2}:5:6`;
const readBefore = JSON.stringify({ "footage.mp4": { stat: footageStat, hash: "read before" } });

function shippedState(content: string): void {
  const collection = { latest: null, revisions: {}, unversioned: [] };
  disk.files.set(
    `${PROJECT}\\.hyperframes\\video-state.json`,
    JSON.stringify({
      version: 1,
      historyId: ID,
      currentRevision: "r1",
      pendingChanges: false,
      files: { "footage.mp4": { hash: "read before", content } },
      revisions: {},
      checks: collection,
      snapshots: collection,
    }),
  );
}

beforeEach(() => {
  disk.files.clear();
  disk.touched.length = 0;
  disk.files.set(`${PROJECT}\\.hyperframes\\history-id`, ID);
});

// fails without the fix: the folder was worked out from `content`, so opening a project looked on another computer
it.each([
  ["a share", `\\\\host\\share\\${ID}\\blobs\\ab\\abc`],
  ["a share with slashes", `//host/share/${ID}/blobs/ab/abc`],
  ["a share with mixed slashes", `\\/host\\share/${ID}\\blobs/ab\\abc`],
  ["a long-form share", `\\\\?\\UNC\\host\\share\\${ID}\\blobs\\ab\\abc`],
  ["a device-form share", `\\\\.\\UNC\\host\\share\\${ID}\\blobs\\ab\\abc`],
  ["a file link", `file://host/share/${ID}/blobs/ab/abc`],
  ["another drive", `D:\\elsewhere\\${ID}\\blobs\\ab\\abc`],
])("a project whose state file names %s is read without looking there", async (_, content) => {
  shippedState(content);

  const { fingerprint } = await beginArtifactCapture(PROJECT, ROOT);

  expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
  expect(
    disk.touched.filter((path) => !path.startsWith(PROJECT) && !path.startsWith(ROOT)),
  ).toEqual([]);
  expect(disk.touched).toContain(`${HERE}\\project.json`);
});

it("footage this computer read before is still not read again", async () => {
  shippedState(`${HERE}\\blobs\\ab\\abc`);
  const inFull = await beginArtifactCapture(PROJECT, ROOT);
  disk.files.set(`${HERE}\\project.json`, JSON.stringify({ dir: PROJECT, ino: 7, born: 1 }));
  disk.files.set(`${HERE}\\stat.json`, readBefore);

  expect((await beginArtifactCapture(PROJECT, ROOT)).fingerprint).not.toBe(inFull.fingerprint);
  expect((await beginArtifactCapture(PROJECT, ROOT)).revision).toBe("r1");
  expect(inFull.revision).toBeNull();
});
