import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AdmZip from "adm-zip";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { waitForTestCondition } from "../utils/processTestUtils.js";
import { stagePublishFiles, type StagedFile } from "../utils/publishProject.js";
import {
  DIRECT_UPLOAD_LIMIT_BYTES,
  ZIP_BUDGET_BYTES,
  zipWithinUploadLimit,
} from "./cloudArchive.js";

const LOADS_THE_PRODUCER_MS = 90_000;
vi.setConfig({ testTimeout: LOADS_THE_PRODUCER_MS });

function project(size = ZIP_BUDGET_BYTES) {
  const dir = mkdtempSync(join(tmpdir(), "hf-large-zip-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "index.html"), "hello");
  const path = join(dir, "data.bin");
  writeFileSync(path, "start");
  truncateSync(path, size);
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

it.each([ZIP_BUDGET_BYTES, DIRECT_UPLOAD_LIMIT_BYTES + 1])(
  "checks compressible input of %i bytes even if its raw size exceeds the zip limit",
  async (size) => {
    const { files, path } = project(size);
    truncateSync(path, 1);
    await expect(zipWithinUploadLimit(files)).rejects.toThrow("changed on disk");
  },
);

it("stops deflating once the zip exceeds the limit, before opening the next entry", async () => {
  const { files, path } = project();
  truncateSync(path, 1);
  const limit = 64 * 1024;
  const inputs = new Map<string, StagedFile>();
  inputs.set("noise.wav", randomBytes(1024 * 1024));
  inputs.set("unread.bin", files.get("data.bin")!);
  const result = await zipWithinUploadLimit(inputs, limit);
  expect(result.archive).toBeUndefined();
  expect(result.partial).toBe(true);
  expect(result.sizeBytes).toBeGreaterThan(limit);
  expect(result.sizeBytes).toBeLessThan(1024 * 1024);
});

/** A CLI of its own zipping a project, with a temp folder of its own, caught while it writes the ZIP or keeps it. */
async function zippingCli(phase: "writing" | "zipped") {
  const root = mkdtempSync(join(tmpdir(), "hf-zip-stop-"));
  const [dir, temp, done] = ["project", "temp", "done"].map((name) => join(root, name)) as [
    string,
    string,
    string,
  ];
  mkdirSync(dir);
  mkdirSync(temp);
  writeFileSync(join(dir, "index.html"), "hello");
  writeFileSync(join(dir, "data.bin"), "");
  // Sparse: no disk, yet long enough to deflate that the ZIP is caught half written.
  truncateSync(join(dir, "data.bin"), phase === "writing" ? 2 ** 31 - 1024 : ZIP_BUDGET_BYTES + 1);
  const fixture = join(import.meta.dirname, "cloudArchive.fixture.ts");
  const child = spawn(process.execPath, ["--import", "tsx", fixture, dir, done], {
    stdio: "inherit",
    env: { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp },
  });
  const ended = once(child, "exit");
  onTestFinished(async () => {
    child.kill("SIGKILL");
    await ended;
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const uploads = () => readdirSync(temp).filter((name) => name.startsWith("hf-cloud-"));
  await waitForTestCondition(() => {
    if (child.exitCode !== null) throw new Error(`The CLI ended early: ${child.exitCode}`);
    if (phase === "zipped") return existsSync(done);
    const [upload] = uploads();
    const zip = upload && statSync(join(temp, upload, "project.zip"), { throwIfNoEntry: false });
    return Boolean(zip && zip.size > 0);
  }, 60_000);
  expect(existsSync(done)).toBe(phase === "zipped");
  expect(uploads()).toHaveLength(1);
  return {
    child,
    ended,
    temp,
    uploads,
    finished: () => existsSync(done),
    failure: () => existsSync(`${done}.failed`),
  };
}

// Windows has no stop signal to send: its process.kill ends a process outright, the case after this one.
describe.skipIf(process.platform === "win32")("a CLI stopped with its zip on disk", () => {
  it.each([
    ["SIGTERM", "writing", 143],
    ["SIGINT", "writing", 130],
    ["SIGTERM", "zipped", 143],
  ] as const)("%s while %s removes the folder", async (signal, phase, code) => {
    const { child, ended, uploads, finished, failure } = await zippingCli(phase);
    child.kill(signal);
    expect(await ended).toEqual([code, null]);
    expect(uploads()).toEqual([]);
    expect(failure(), "a stop is not reported as a failure").toBe(false);
    expect(finished(), "a stopped zip is not finished first").toBe(phase === "zipped");
  });
});

it("removes the folder of a killed CLI before the next zip, and leaves a running one's", async () => {
  const { child, ended, temp, uploads } = await zippingCli("zipped");
  for (const key of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(key, temp);
  onTestFinished(() => void vi.unstubAllEnvs());
  const { files } = project();
  const zipAgain = async () => {
    const { archive } = await zipWithinUploadLimit(files);
    if (!archive || !("cleanup" in archive)) throw new Error("expected a file-backed archive");
    archive.cleanup();
  };
  await zipAgain();
  expect(uploads()).toHaveLength(1);
  child.kill("SIGKILL");
  await ended;
  await zipAgain();
  expect(uploads()).toEqual([]);
});
