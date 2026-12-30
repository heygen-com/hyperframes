import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { previewSessionPath, writePreviewSession } from "./previewLifecycle.js";

const refusals = vi.hoisted(() => ({ left: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const renameSync: typeof fs.renameSync = (from, to) => {
    if (refusals.left-- > 0) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    fs.renameSync(from, to);
  };
  return { ...fs, default: { ...fs, renameSync }, renameSync };
});

it("records a started preview while Windows still holds the old record for a moment", () => {
  const stateHome = mkdtempSync(join(tmpdir(), "hf-preview-lock-"));
  onTestFinished(() => rmSync(stateHome, { recursive: true, force: true }));
  const { platform } = process;
  onTestFinished(() => void Object.defineProperty(process, "platform", { value: platform }));
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  const projectDir = join(stateHome, "film");
  const session = { pid: 55, projectDir, logPath: join(stateHome, "film.log") };
  writePreviewSession({ ...session, port: 3210 }, stateHome);

  refusals.left = 2;
  writePreviewSession({ ...session, port: 3211 }, stateHome);

  const path = previewSessionPath(projectDir, stateHome);
  expect(JSON.parse(readFileSync(path, "utf8")).port).toBe(3211);
  expect(readdirSync(dirname(path))).toHaveLength(1);
});
