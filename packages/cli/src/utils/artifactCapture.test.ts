import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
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
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { runCommand } from "citty";
import { Hono } from "hono";
import {
  recordArtifact,
  recordedHistoryDir,
  takeHistoryOwnership,
  type VideoState,
} from "@hyperframes/studio-server/history";
import { captureArtifactRevision } from "./artifactCapture.js";
import { historyDeps, withOwner, writeTurn } from "./historyOwner.js";
import { readLeftFiles } from "./readLeftFiles.js";
import { commandStarts, commandsStillRun, mayLeaveReader } from "./startLeftReader.js";
import { consumeCommandResult } from "./commandResult.js";
import check from "../commands/check.js";
const opening = vi.hoisted(() => ({ refused: undefined as (() => Promise<void>) | undefined }));
vi.mock("@hyperframes/studio-server/history", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hyperframes/studio-server/history")>();
  const openProjectHistory: typeof actual.openProjectHistory = (options) =>
    actual.openProjectHistory(options).catch(async (error: unknown) => {
      const { refused } = opening;
      opening.refused = undefined;
      await refused?.();
      throw error;
    });
  return { ...actual, openProjectHistory };
});
const roots: string[] = [];
const originalRoot = historyDeps.historyRoot;
const originalFindServer = historyDeps.findServer;
const originalStartLeftReader = historyDeps.startLeftReader;
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  historyDeps.historyRoot = originalRoot;
  historyDeps.findServer = originalFindServer;
  historyDeps.startLeftReader = originalStartLeftReader;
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
async function leftFilm(files: Record<string, number>) {
  const f = await fixture();
  await writeTurn(f.dir, null);
  for (const [path, size] of Object.entries(files)) {
    writeFileSync(join(f.dir, path), "");
    truncateSync(join(f.dir, path), size);
  }
  const asked: string[] = [];
  historyDeps.startLeftReader = async (dir) => void asked.push(dir);
  const first = await captureArtifactRevision(f.dir);
  return { ...f, asked, first };
}
const LARGE = 300 * 1024 ** 2;
it("answers before a large file beside the film is read, and the reader gives the next check its version", async () => {
  const f = await leftFilm({ "a.mp4": LARGE, "b.mp4": LARGE + 1 });
  expect(f.first).toMatchObject({ revision: null, unread: ["a.mp4", "b.mp4"] });
  expect(f.asked.length).toBeGreaterThan(0);
  await readLeftFiles(f.dir);
  f.asked.length = 0;
  const second = await captureArtifactRevision(f.dir);
  expect(second.unread).toBeUndefined();
  expect(second.revision).toBe(f.state().currentRevision);
  expect(f.asked).toEqual([]);
});
it("reads the other files when one cannot be read", async () => {
  const f = await leftFilm({ "a.mp4": LARGE, "b.mp4": LARGE + 1 });
  chmodSync(join(f.dir, "a.mp4"), 0o000);
  await readLeftFiles(f.dir);
  expect((await captureArtifactRevision(f.dir)).unread).toEqual(["a.mp4"]);
});
it("rests while a command runs, then goes on, and a second reader leaves the work to it", async () => {
  const f = await leftFilm({ "a.mp4": LARGE });
  let looks = 0;
  let isRunning = true;
  const reading = readLeftFiles(f.dir, async () => {
    looks += 1;
    return isRunning;
  });
  await expect.poll(() => looks, { timeout: 5_000 }).toBeGreaterThan(2);
  let looksOfSecond = 0;
  await readLeftFiles(f.dir, async () => {
    looksOfSecond += 1;
    return false;
  });
  expect(looksOfSecond).toBe(0);
  expect((await captureArtifactRevision(f.dir)).unread).toEqual(["a.mp4"]);
  isRunning = false;
  await reading;
  expect((await captureArtifactRevision(f.dir)).unread).toBeUndefined();
});
it("rests until every command that left files is over, also when one that began later ends first", async () => {
  const f = await leftFilm({ "a.mp4": LARGE });
  const command = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  const home = (await recordedHistoryDir(f.dir, historyDeps.historyRoot))!;
  const killed = String(spawnSync(process.execPath, ["-e", ""]).pid);
  commandStarts(home, Number(killed));
  commandStarts(home, command.pid);
  const laterEnds = commandStarts(home);
  expect(readdirSync(join(home, "commands"))).not.toContain(killed);
  laterEnds();
  expect(readdirSync(join(home, "commands"))).toEqual([String(command.pid)]);
  let isOver = false;
  const reading = readLeftFiles(f.dir).finally(() => (isOver = true));
  await expect.poll(() => readdirSync(home)).toContain("reader");
  await new Promise((settle) => setTimeout(settle, 1_000));
  expect(isOver).toBe(false);
  command.kill();
  await reading;
  expect((await captureArtifactRevision(f.dir)).unread).toBeUndefined();
});
it.skipIf(process.platform === "win32").each(["", "1"])(
  "counts a command that leaves no file until it is over, with CI=%j",
  async (ci) => {
    vi.stubEnv("CI", ci);
    const f = await leftFilm({});
    const home = (await recordedHistoryDir(f.dir, historyDeps.historyRoot))!;
    expect(f.asked).toEqual([]);
    expect(readdirSync(join(home, "commands"))).toEqual([String(process.pid)]);
    expect(commandsStillRun(home)()).toBe(false);
    process.listeners("exit").at(-1)!(0);
    expect(readdirSync(join(home, "commands"))).toEqual([]);
  },
);
it.skipIf(process.platform === "win32")(
  "knows a running command from another shell, and not another process under its number",
  async () => {
    const f = await leftFilm({});
    const home = (await recordedHistoryDir(f.dir, historyDeps.historyRoot))!;
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    onTestFinished(() => void other.kill());
    vi.stubEnv("TZ", "America/New_York");
    const file = join(home, "commands", String(other.pid));
    // As on macOS, where the answer is the printed start time.
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    commandStarts(home, other.pid);
    vi.stubEnv("TZ", "Asia/Tokyo");
    expect(readFileSync(file, "utf8")).toContain("posix:");
    expect(commandsStillRun(home)()).toBe(true);
    writeFileSync(file, `${readFileSync(file, "utf8")}0`);
    expect(commandsStillRun(home)()).toBe(false);
    commandStarts(home)();
    expect(readdirSync(join(home, "commands"))).not.toContain(String(other.pid));
    writeFileSync(file, "");
    expect(commandsStillRun(home)()).toBe(true);
  },
);
it("reads nothing while an agent's turn is open, and leaves the turn whole", async () => {
  const f = await leftFilm({ "a.mp4": LARGE });
  const who = { kind: "agent", name: "bot" } as const;
  const id = randomUUID();
  const turn = { id, who, label: "Turn", startedAt: Date.now(), lastWriteAt: Date.now() };
  await writeTurn(f.dir, { ...turn, via: "direct", parts: [] });
  let looks = 0;
  await readLeftFiles(f.dir, async () => {
    looks += 1;
    return false;
  });
  expect(looks).toBe(0);
  await withOwner(f.dir, async (_, open) => expect(open?.id).toBe(id));
});
// Windows moves no folder while a file in it is open, and gets no reader.
const isWindows = process.platform === "win32";
it.skipIf(isWindows)(
  "starts no history for another project that took the folder while it read",
  async () => {
    const f = await leftFilm({ "a.mp4": LARGE });
    const moved = `${f.dir}-moved`;
    roots.push(moved);
    await readLeftFiles(f.dir, async () => {
      if (existsSync(moved)) return false;
      renameSync(f.dir, moved);
      mkdirSync(f.dir);
      writeFileSync(join(f.dir, "index.html"), "<html>another</html>");
      // Still the same file at its path, so it is read to the end.
      symlinkSync(join(moved, "a.mp4"), join(f.dir, "a.mp4"));
      return false;
    });
    expect(readdirSync(f.dir).sort()).toEqual(["a.mp4", "index.html"]);
  },
);
it("does not wait for a history the app keeps open, only for the reader", async () => {
  const f = await leftFilm({});
  const home = (await recordedHistoryDir(f.dir, historyDeps.historyRoot))!;
  const change = (text: string) => writeFileSync(join(f.dir, "index.html"), `<html>${text}</html>`);
  const releaseApp = await takeHistoryOwnership(home, 0);
  const timers = vi.spyOn(globalThis, "setTimeout");
  const looksAgain = () => timers.mock.calls.filter(([, ms]) => ms === 50).length;
  change("beside the app");
  expect((await captureArtifactRevision(f.dir)).revision).toBeNull();
  expect(looksAgain()).toBe(0);

  const releaseReader = await takeHistoryOwnership(join(home, "reader"), 0);
  change("beside the reader");
  const capture = captureArtifactRevision(f.dir);
  await expect.poll(looksAgain, { timeout: 5_000 }).toBeGreaterThan(0);
  await releaseApp();
  expect((await capture).revision).toBeTruthy();
  await releaseReader();
});
it("takes a history whose keeper let go right after it refused", async () => {
  const f = await leftFilm({});
  const home = (await recordedHistoryDir(f.dir, historyDeps.historyRoot))!;
  const release = await takeHistoryOwnership(home, 0);
  opening.refused = release;
  writeFileSync(join(f.dir, "index.html"), "<html>changed</html>");
  expect((await captureArtifactRevision(f.dir)).revision).toBeTruthy();
  expect(opening.refused).toBeUndefined();
});
it("answers as ever when no reader can be started", async () => {
  const f = await leftFilm({ "a.mp4": LARGE });
  historyDeps.startLeftReader = () => Promise.reject(new Error("EISDIR"));
  expect((await captureArtifactRevision(f.dir)).unread).toEqual(["a.mp4"]);
  expect((await captureArtifactRevision(f.dir)).unread).toEqual(["a.mp4"]);
});
it("leaves no process behind on Windows", () => {
  vi.stubEnv("CI", "");
  vi.stubEnv("HYPERFRAMES_NO_WARM_CHECK", "");
  expect([mayLeaveReader("win32"), mayLeaveReader("darwin")]).toEqual([false, true]);
  vi.stubEnv("HYPERFRAMES_NO_WARM_CHECK", "1");
  expect(mayLeaveReader("darwin")).toBe(false);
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
