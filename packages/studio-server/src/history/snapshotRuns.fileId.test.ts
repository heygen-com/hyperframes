import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { finishSnapshotCleanup, ownSnapshotRun, releaseSnapshotRun } from "./snapshotRuns.js";

const disk = vi.hoisted(() => ({ id: 0n }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  type Stats = { ino: number | bigint } | undefined;
  type Read = (target: unknown, options?: { bigint?: boolean }) => Stats;
  const withId =
    (read: Read): Read =>
    (target, options) => {
      const stats = read(target, options);
      if (stats) stats.ino = options?.bigint ? disk.id : Number(disk.id);
      return stats;
    };
  const fstatSync = withId(real.fstatSync as unknown as Read);
  const lstatSync = withId(real.lstatSync as unknown as Read);
  return { ...real, fstatSync, lstatSync, default: { ...real, fstatSync, lstatSync } };
});

it.each([
  ["leaves an owner file alone when its id only rounds to the one it made", 2n ** 60n + 1n, false],
  ["releases the owner file it made", 2n ** 60n, true],
])("%s", (_name, idAtRelease, released) => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), "hf-snapshot-ids-")));
  onTestFinished(() => rmSync(project, { recursive: true, force: true }));
  const run = join(project, ".hyperframes", "artifacts", "snapshots", randomUUID());
  disk.id = 2n ** 60n;
  ownSnapshotRun(project, run);
  disk.id = idAtRelease;
  releaseSnapshotRun(project, run);
  const owner = JSON.parse(readFileSync(join(run, ".capture-owner.json"), "utf8"));
  expect(owner.released === true).toBe(released);
});

it.each([
  ["keeps a folder that took an old run's place", 2n ** 60n + 1n, true],
  ["removes the old run it chose", 2n ** 60n, false],
])("%s", (_name, idAtRemoval, kept) => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), "hf-snapshot-ids-")));
  onTestFinished(() => rmSync(project, { recursive: true, force: true }));
  const path = join(project, ".hyperframes", "artifacts", "snapshots", randomUUID());
  mkdirSync(path, { recursive: true });
  disk.id = 2n ** 60n;
  const stat = lstatSync(path, { bigint: true });
  disk.id = idAtRemoval;
  finishSnapshotCleanup(project, [{ path, stat }]);
  expect(existsSync(path)).toBe(kept);
});
