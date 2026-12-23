import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { openProjectHistory } from "./projectHistory.js";
import {
  beginArtifactCapture,
  recordArtifacts,
  recordRenderSuccess,
  type VideoState,
} from "./videoState.js";

// File ids past 2^53, where a JS number can no longer tell neighbouring ids apart: the opened file and the path's.
const ids = vi.hoisted(() => ({
  opened: undefined as bigint | undefined,
  named: new Map<string, bigint>(),
}));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const withId = <T extends (...args: never[]) => unknown>(
    read: T,
    id: (target: unknown) => bigint | undefined,
  ) =>
    ((target: unknown, options?: { bigint?: boolean }) => {
      const stats = (read as (t: unknown, o?: unknown) => { ino: number | bigint } | undefined)(
        target,
        options,
      );
      const set = id(target);
      if (stats && set !== undefined) stats.ino = options?.bigint ? set : Number(set);
      return stats;
    }) as unknown as T;
  const fstatSync = withId(real.fstatSync, () => ids.opened);
  const lstatSync = withId(real.lstatSync, (path) => ids.named.get(String(path)));
  return { ...real, fstatSync, lstatSync, default: { ...real, fstatSync, lstatSync } };
});

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});
async function fixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hf-artifact-cleanup-")));
  const projectDir = join(root, "project");
  fs.mkdirSync(projectDir);
  fs.writeFileSync(join(projectDir, "index.html"), "initial");
  const history = await openProjectHistory({ projectDir, historyRoot: join(root, "history") });
  cleanup.push(async () => {
    await history.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const state = (): VideoState =>
    JSON.parse(fs.readFileSync(join(projectDir, ".hyperframes/video-state.json"), "utf8"));
  const output = join(projectDir, ".hyperframes", "out.mp4");
  fs.writeFileSync(output, "video");
  async function edit(text: string) {
    const window = await history.beginWindow({ kind: "person", name: "You" }, "Edit");
    fs.writeFileSync(join(projectDir, "index.html"), text);
    await window.close();
    return state().currentRevision!;
  }
  async function artifacts(id: string, custom = false) {
    const capture = await beginArtifactCapture(projectDir);
    const image = join(
      projectDir,
      custom ? "custom.png" : `.hyperframes/artifacts/snapshots/${id}.png`,
    );
    const report = join(projectDir, `.hyperframes/artifacts/checks/${id}.json`);
    for (const path of [image, report]) {
      fs.mkdirSync(join(path, ".."), { recursive: true });
      fs.writeFileSync(path, id);
    }
    await recordArtifacts(projectDir, capture, [
      { kind: "snapshot", id, scope: "full", image, time: 1 },
      { kind: "check", id, scope: "project", report, metadata: { ok: true } },
    ]);
    return { image, report };
  }
  const render = async () =>
    recordRenderSuccess(
      fs.realpathSync(projectDir),
      output,
      "completed",
      await beginArtifactCapture(projectDir),
    );
  return { projectDir, state, edit, artifacts, render, output };
}

it("keeps an old artifact when the file at its path is another one whose id rounds to the same number", async () => {
  const f = await fixture();
  await f.edit("one");
  const a1 = await f.artifacts("one");
  await f.render();
  await f.edit("two");
  await f.artifacts("two");
  await f.render();
  await f.render();
  await f.edit("three");
  await f.artifacts("three");
  ids.opened = 2n ** 60n;
  ids.named.set(a1.image, 2n ** 60n + 1n);
  ids.named.set(a1.report, 2n ** 60n);
  try {
    await f.render();
  } finally {
    ids.opened = undefined;
    ids.named.clear();
  }
  expect(fs.existsSync(a1.image)).toBe(true);
  expect(fs.existsSync(a1.report)).toBe(false);
});
