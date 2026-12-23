import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createAdaptorServer } from "@hono/node-server";
import {
  createStudioApi,
  openProjectHistory,
  type StudioApiAdapter,
} from "@hyperframes/studio-server";
import { afterEach, expect, it } from "vitest";
import { runCommand } from "citty";
import { Hono } from "hono";
import { recordArtifact, type VideoState } from "@hyperframes/studio-server/history";
import { runAfterAnswer } from "./afterAnswer.js";
import { captureArtifactRevision } from "./artifactCapture.js";
import { historyDeps, withOwner, writeTurn } from "./historyOwner.js";
import { consumeCommandResult } from "./commandResult.js";
import check from "../commands/check.js";
const roots: string[] = [];
const originalRoot = historyDeps.historyRoot;
const originalFindServer = historyDeps.findServer;
const originalReadLeftAtMostMs = historyDeps.readLeftAtMostMs;
afterEach(() => {
  historyDeps.historyRoot = originalRoot;
  historyDeps.findServer = originalFindServer;
  historyDeps.readLeftAtMostMs = originalReadLeftAtMostMs;
  consumeCommandResult();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "hf-artifact-revision-"));
  roots.push(dir);
  historyDeps.historyRoot = mkdtempSync(join(tmpdir(), "hf-artifact-history-"));
  roots.push(historyDeps.historyRoot);
  writeFileSync(join(dir, "index.html"), "<html>before</html>");
  const who = { kind: "agent", name: "test-agent" } as const;
  await withOwner(dir, async (owner) => {
    const turn = await owner.begin(who, "Edit video");
    await writeTurn(dir, {
      ...turn,
      who,
      label: "Edit video",
      via: owner.via,
      lastWriteAt: Date.now(),
      parts: [],
    });
  });
  return {
    dir,
    state: (): VideoState =>
      JSON.parse(readFileSync(join(dir, ".hyperframes/video-state.json"), "utf8")),
  };
}
it("records edit-then-check before the next agent step, preserving the actor", async () => {
  const f = await fixture();
  for (const text of ["first", "second"]) {
    writeFileSync(join(f.dir, "index.html"), `<html>${text}</html>`);
    await runCommand(check, { rawArgs: [f.dir, "--json"] });
    consumeCommandResult();
    const state = f.state();
    const revision = state.currentRevision!;
    expect(state.checks.latest?.revision).toBe(revision);
    expect(state.checks.revisions[revision]).toHaveLength(1);
    expect(state.checks.unversioned).toHaveLength(0);
    expect(state.revisions[revision]?.actor).toEqual({ kind: "agent", name: "test-agent" });
    expect(readFileSync(state.files["index.html"]!.content, "utf8")).toBe(`<html>${text}</html>`);
  }
  const revision = f.state().currentRevision;
  await captureArtifactRevision(f.dir);
  expect(f.state().currentRevision).toBe(revision);
  expect(Object.keys(f.state().checks.revisions)).toHaveLength(2);
});
it("answers before a large file beside the film is read, then reads it for the next command", async () => {
  const f = await fixture();
  const large = join(f.dir, "unused.mp4");
  writeFileSync(large, "");
  truncateSync(large, 300 * 1024 ** 2);
  const revisionWhileInTurn = await captureArtifactRevision(f.dir);
  // The turn's own large file is read with it, never left to be filed as somebody else's.
  expect(revisionWhileInTurn.unread).toBeUndefined();
  historyDeps.readLeftAtMostMs = 60_000;
  await writeTurn(f.dir, null);
  truncateSync(large, 301 * 1024 ** 2);
  const first = await captureArtifactRevision(f.dir);
  expect(first).toMatchObject({ revision: null, unread: ["unused.mp4"] });
  await runAfterAnswer();
  const second = await captureArtifactRevision(f.dir);
  expect(second.unread).toBeUndefined();
  expect(second.revision).toBe(f.state().currentRevision);
});
it("gives a file too large for one turn more time each command, until its checks get a version", async () => {
  const f = await fixture();
  await writeTurn(f.dir, null);
  writeFileSync(join(f.dir, "unused.mp4"), "");
  truncateSync(join(f.dir, "unused.mp4"), 1024 ** 3);
  historyDeps.readLeftAtMostMs = 40;
  let commands = 0;
  let revision: string | null = null;
  while (!revision && commands < 12) {
    commands += 1;
    ({ revision } = await captureArtifactRevision(f.dir));
    await runAfterAnswer();
  }
  expect(revision).toBe(f.state().currentRevision);
  expect(commands).toBeGreaterThan(2);
}, 60_000);
it("leaves an agent's turn whole: no reading after the answer while one is open", async () => {
  const f = await fixture();
  await writeTurn(f.dir, null);
  const large = join(f.dir, "unused.mp4");
  writeFileSync(large, "");
  truncateSync(large, 300 * 1024 ** 2);
  await captureArtifactRevision(f.dir);
  const who = { kind: "agent", name: "bot" } as const;
  const id = randomUUID();
  const turn = { id, who, label: "Turn", startedAt: Date.now(), lastWriteAt: Date.now() };
  await writeTurn(f.dir, { ...turn, via: "direct", parts: [] });
  await runAfterAnswer();
  await withOwner(f.dir, async (_, open) => expect(open?.id).toBe(id));
});
it("does not assign results when inputs change during capture", async () => {
  const f = await fixture();
  writeFileSync(join(f.dir, "index.html"), "<html>first</html>");
  const capture = await captureArtifactRevision(f.dir);
  expect(capture.revision).toBeTruthy();
  writeFileSync(join(f.dir, "index.html"), "<html>second</html>");
  const image = join(f.dir, ".hyperframes/frame.png");
  writeFileSync(image, "image");
  await recordArtifact(f.dir, capture, { kind: "snapshot", id: "frame", scope: "full", image });
  await captureArtifactRevision(f.dir);
  expect(f.state().snapshots.unversioned[0]?.attribution).toBe("inputs-changed");
  expect(f.state().snapshots.latest?.revision).toBeNull();
});

it("a check run while the app keeps the history open is still recorded, never under an unfiled revision", async () => {
  const f = await fixture();
  // Held here as the desktop app holds every open project's history; the CLI runs as the app runs it, a child.
  const held = await openProjectHistory({
    projectDir: f.dir,
    historyRoot: historyDeps.historyRoot,
    undoScope: "everyone",
  });
  const cli = resolve(fileURLToPath(import.meta.url), "..", "..", "cli.ts");
  const checkFromChild = () => {
    const run = spawnSync("bun", ["run", cli, "check", "--json", f.dir], {
      encoding: "utf-8",
      env: {
        ...process.env,
        HYPERFRAMES_HISTORY_ROOT: historyDeps.historyRoot,
        HYPERFRAMES_SKIP_UPDATE_CHECK: "1",
        HYPERFRAMES_NO_TELEMETRY: "1",
      },
    });
    expect(run.stderr).not.toContain("not recorded");
  };
  try {
    writeFileSync(join(f.dir, "index.html"), "<html>filed</html>");
    await held.checkpoint();
    checkFromChild();
    expect(f.state().currentRevision).toBeTruthy();
    expect(f.state().checks.latest?.revision).toBe(f.state().currentRevision);

    writeFileSync(join(f.dir, "index.html"), "<html>not filed yet</html>");
    checkFromChild();
    expect(f.state().checks.latest?.revision).toBeNull();
    expect(f.state().checks.unversioned).toHaveLength(1);
  } finally {
    await held.close();
  }
});

// fails without the fix: the refused claim draft (EPERM in a macOS sandbox, EACCES here) failed the capture.
it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "skips a history another process holds when this run cannot write its folder",
  async () => {
    const f = await fixture();
    const [id] = readdirSync(historyDeps.historyRoot).filter((name) =>
      existsSync(join(historyDeps.historyRoot, name, "log.jsonl")),
    );
    const home = join(historyDeps.historyRoot, id!);
    writeFileSync(join(home, "owner.pid"), String(process.ppid));
    chmodSync(home, 0o555);
    try {
      await expect(captureArtifactRevision(f.dir)).resolves.toMatchObject({
        fingerprint: expect.any(String),
      });
    } finally {
      chmodSync(home, 0o755);
    }
  },
);

it("posts a preview checkpoint instead of sending GET", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-artifact-preview-"));
  roots.push(dir);
  historyDeps.historyRoot = mkdtempSync(join(tmpdir(), "hf-artifact-preview-history-"));
  roots.push(historyDeps.historyRoot);
  writeFileSync(join(dir, "index.html"), "<html>preview</html>");
  const history = await openProjectHistory({
    projectDir: dir,
    historyRoot: historyDeps.historyRoot,
  });
  let checkpoints = 0;
  const checkpoint = history.checkpoint.bind(history);
  history.checkpoint = () => {
    checkpoints += 1;
    return checkpoint();
  };
  const adapter = {
    listProjects: () => [],
    resolveProject: (id: string) => (id === "demo" ? { id, dir } : null),
    history: () => history,
  } as unknown as StudioApiAdapter;
  const server = createAdaptorServer({
    fetch: new Hono().route("/api", createStudioApi(adapter)).fetch,
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const { port } = server.address() as AddressInfo;
  historyDeps.findServer = async () =>
    ({
      port,
      host: "127.0.0.1",
      projectName: "demo",
      projectDir: dir,
      version: "test",
      pid: null,
    }) as never;
  try {
    await withOwner(dir, async (owner) => {
      expect(owner.via).toBe("preview");
      await owner.checkpoint();
    });
    expect(checkpoints).toBe(1);
  } finally {
    server.close();
    await history.close();
  }
});
