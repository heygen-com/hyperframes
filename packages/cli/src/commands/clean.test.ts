import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { runCommand } from "citty";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOwnedRenderDir } from "@hyperframes/producer";
import { consumeCommandResult } from "../utils/commandResult.js";
import cleanCommand, { cleanLeftovers } from "./clean.js";

const history = vi.hoisted(() => ({
  unreadable: false,
  message: "history unreadable",
  projectDirs: [] as string[],
}));
vi.mock("@hyperframes/studio-server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hyperframes/studio-server")>();
  return {
    ...actual,
    listProjectHistories: (root: string) => {
      if (history.unreadable) throw new Error(history.message);
      const planted = history.projectDirs.map((projectDir, i) => ({
        id: `planted-${i}`,
        projectDir,
        lastUsedMs: 0,
      }));
      return [...actual.listProjectHistories(root), ...planted];
    },
  };
});

const JOB = "0f8c2b1e-5d3a-4c7b-9e21-6a4f0d8b3c19";
const SEVEN_HOURS_AGO = (Date.now() - 7 * 60 * 60 * 1000) / 1000;

describe("cleanLeftovers", () => {
  let scratch: string;
  let project: string;
  let renders: string;
  let liveRender: ChildProcess;
  // This machine's real owner stamp, so planted owners differ from it only in pid.
  let stamp: object;

  /** A render temp dir holding one 1000-byte frame, optionally owned and optionally last written 7 h ago. */
  function plant(parent: string, name: string, owner?: number, stale = false): string {
    const dir = join(parent, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "frame_000001.jpg"), Buffer.alloc(1000));
    if (owner) writeFileSync(join(dir, "owner.json"), JSON.stringify({ ...stamp, pid: owner }));
    if (stale)
      for (const path of [join(dir, "frame_000001.jpg"), dir])
        utimesSync(path, SEVEN_HOURS_AGO, SEVEN_HOURS_AGO);
    return dir;
  }

  const run = (overrides: { dryRun?: boolean; snapshots?: boolean; global?: boolean } = {}) =>
    cleanLeftovers({
      projectDir: project,
      dryRun: overrides.dryRun ?? false,
      snapshots: overrides.snapshots ?? false,
      global: overrides.global ?? false,
      historyRoot: join(scratch, "history"),
      tempDir: join(scratch, "tmp"),
      debugDir: join(scratch, "debug"),
    });

  beforeEach(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "hf-clean-")));
    project = join(scratch, "project");
    renders = join(project, "renders");
    mkdirSync(renders, { recursive: true });
    mkdirSync(join(scratch, "tmp"));
    writeFileSync(join(project, "index.html"), '<div data-composition-id="main"></div>');
    const own = createOwnedRenderDir(join(scratch, "self-"));
    stamp = JSON.parse(readFileSync(join(own, "owner.json"), "utf-8"));
    rmSync(own, { recursive: true });
    vi.stubEnv("LOCALAPPDATA", join(scratch, "Local"));
    vi.stubEnv("HOME", scratch);
    vi.stubEnv("USERPROFILE", scratch);
    vi.stubEnv("HYPERFRAMES_EXTRACT_CACHE_DIR", join(scratch, "extract-cache"));
    // Stands in for a render in progress: a running process that owns its work dir.
    liveRender = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
  });
  afterEach(() => {
    liveRender.kill("SIGKILL");
    vi.unstubAllEnvs();
    history.projectDirs = [];
    rmSync(scratch, { recursive: true, force: true });
  });

  it("removes what dead renders left and keeps what a running render uses", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const abandoned = plant(renders, `work-${JOB}-aB3dE9`, dead);
    const staging = plant(renders, ".final.hf-transaction-Zx81Qa", dead);
    const beforeOwners = plant(renders, `work-${JOB}-Oo0000`, undefined, true);
    const oldDebug = plant(join(scratch, "debug"), JOB, undefined, true);
    const windowsLeftover = plant(join(scratch, "tmp"), "hf-render-Qw12Er", dead);
    const cloudUpload = plant(join(scratch, "tmp"), "hf-cloud-Qw12Er", dead);
    const ownCloudFolder = plant(join(scratch, "tmp"), "hf-cloud-backup", undefined, true);
    const live = plant(renders, `work-${JOB}-Ll0000`, liveRender.pid);
    const freshOwnerless = plant(renders, `work-${JOB}-Ff0000`);
    const userFolder = plant(renders, "work-in-progress", undefined, true);
    const debugNotes = plant(join(scratch, "debug"), "my-notes", undefined, true);
    writeFileSync(join(renders, "final.mp4"), "the render");
    plant(project, "snapshots");

    const listed = await run({ dryRun: true, global: true });
    expect(listed.removed.map((item) => item.path).sort()).toEqual(
      [abandoned, staging, beforeOwners, oldDebug, windowsLeftover, cloudUpload].sort(),
    );
    expect(listed.removed.every((item) => item.bytes >= 1000)).toBe(true);
    expect(existsSync(abandoned)).toBe(true);

    await run({ global: true });
    expect(existsSync(ownCloudFolder)).toBe(true);
    expect(readdirSync(renders).sort()).toEqual(
      ["final.mp4", live, freshOwnerless, userFolder].map((path) => basename(path)).sort(),
    );
    expect(existsSync(oldDebug) || existsSync(windowsLeftover)).toBe(false);
    expect(existsSync(debugNotes)).toBe(true);
  });

  it("does not create a Windows work folder to preview a global cleanup", async () => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const temp = join(scratch, "Local", "Temp");
      mkdirSync(temp, { recursive: true });
      for (const key of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(key, temp);
      vi.stubEnv("HYPERFRAMES_EXTRACT_CACHE_DIR", undefined);
      await run({ global: true, dryRun: true });
      expect(existsSync(join(scratch, ".cache", "hyperframes", "work"))).toBe(false);
    } finally {
      platform.mockRestore();
    }
  });

  it.each(["default", "custom"])(
    "cleans legacy and %s Windows work and frames only with --global",
    async (location) => {
      const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      try {
        const legacy = join(scratch, "Local", "hyperframes", "work");
        const custom = location === "custom" ? join(scratch, "custom") : undefined;
        vi.stubEnv("HYPERFRAMES_CACHE_DIR", custom);
        const profile = join(custom ?? join(scratch, ".cache", "hyperframes"), "work");
        const oldWork = plant(profile, "hf-render-Zy13AB", undefined, true);
        const abandoned = plant(legacy, "hf-render-Qw12Er", undefined, true);
        const cache = join(legacy, "hyperframes-extract-cache-" + (process.getuid?.() ?? "u"));
        const partial = plant(cache, "hfcache-old.partial-1", undefined, true);
        const oldFrames = plant(
          join(profile, basename(cache)),
          "hfcache-old.partial-2",
          undefined,
          true,
        );
        const leftovers = [abandoned, partial, oldWork, oldFrames];
        await run();
        expect(leftovers.every((path) => existsSync(path))).toBe(true);
        await run({ global: true });
        expect(leftovers.filter((path) => existsSync(path))).toEqual([]);
      } finally {
        platform.mockRestore();
      }
    },
  );

  it("cleans only abandoned Windows work and frames after the cache moves", async () => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const old = join(scratch, ".cache", "hyperframes", "work");
      const custom = join(scratch, "custom");
      vi.stubEnv("HYPERFRAMES_CACHE_DIR", custom);
      const cache = join(old, "hyperframes-extract-cache-" + (process.getuid?.() ?? "u"));
      const abandoned = plant(old, "hf-render-Ab1234", undefined, true);
      const partial = plant(cache, "hfcache-old.partial-1", undefined, true);
      const moved = plant(join(custom, "work"), "hf-render-Cd5678", undefined, true);
      const live = plant(old, "hf-render-Ef1234", liveRender.pid);
      const unrelated = plant(old, "keep", undefined, true);
      const linked = join(old, "hf-render-Gh5678");
      symlinkSync(unrelated, linked, "junction");

      await run({ global: true });
      expect([abandoned, partial, moved].filter((dir) => existsSync(dir))).toEqual([]);
      expect([live, unrelated, linked].every((dir) => existsSync(dir))).toBe(true);
    } finally {
      platform.mockRestore();
    }
  });

  it("clears the default Windows frame cache with an override, never through a link", async () => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const name = `hyperframes-extract-cache-${process.getuid?.() ?? "u"}`;
      const earlier = join(scratch, "tmp", name);
      const linked = join(scratch, "linked");
      const own = plant(linked, "film.partial-backup", undefined, true);
      symlinkSync(linked, earlier, "junction");
      await run({ global: true });
      expect(existsSync(own)).toBe(true);

      rmSync(earlier);
      const left = plant(earlier, "hfcache-old.partial-1", undefined, true);
      const inUse = process.env["HYPERFRAMES_EXTRACT_CACHE_DIR"];
      vi.stubEnv("HYPERFRAMES_EXTRACT_CACHE_DIR", earlier);
      expect((await run({ dryRun: true, global: true })).removed).toHaveLength(1);
      vi.stubEnv("HYPERFRAMES_EXTRACT_CACHE_DIR", inUse);
      await run({ global: true });
      expect(existsSync(left)).toBe(false);
    } finally {
      platform.mockRestore();
    }
  });

  it("removes the half film a killed render was copying out, and only counts it in a dry run", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const staging = plant(renders, ".half.hf-transaction-Hh12Qa", dead);
    const half = join(renders, "half.mp4");
    writeFileSync(half, "half");
    const { dev, ino } = statSync(half, { bigint: true });
    writeFileSync(join(staging, "half.mp4"), "half and the rest");
    const note = { name: "half.mp4", file: `${dev}:${ino}` };
    writeFileSync(join(staging, "copying-out.json"), JSON.stringify(note));
    await run({ dryRun: true });
    expect([existsSync(half), existsSync(staging)]).toEqual([true, true]);
    await run();
    expect([existsSync(half), existsSync(staging)]).toEqual([false, false]);
  });

  // fails without the fix: a plain clean swept temp, debug renders and every known project.
  it("touches only the project by default, and labels what --global adds", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const own = plant(renders, `work-${JOB}-Pr0000`, dead);
    const tempLeftover = plant(join(scratch, "tmp"), "hf-render-Gl0000", dead);
    const oldDebug = plant(join(scratch, "debug"), JOB, undefined, true);
    const other = join(scratch, "other");
    mkdirSync(other);
    writeFileSync(join(other, "index.html"), '<div data-composition-id="main"></div>');
    const otherSnapshots = plant(other, "snapshots");
    history.projectDirs = [other];
    const otherLeftover = plant(join(other, "renders"), `work-${JOB}-Ot0000`, dead);

    const plain = await run({ snapshots: true });
    expect(plain.removed.map((item) => [item.scope, item.path])).toEqual([["project", own]]);
    expect([tempLeftover, oldDebug, otherLeftover, otherSnapshots].every(existsSync)).toBe(true);

    const wide = await run({ dryRun: true, global: true, snapshots: true });
    const scopes = new Map(wide.removed.map((item) => [item.path, item.scope]));
    expect(scopes.get(tempLeftover)).toBe("global");
    expect(scopes.get(oldDebug)).toBe("global");
    expect(scopes.get(otherLeftover)).toBe("global");
    expect(scopes.has(otherSnapshots)).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports a leftover it cannot remove and still removes the rest",
    async () => {
      const dead = spawnSync(process.execPath, ["-e", ""]).pid;
      const stuck = plant(renders, `work-${JOB}-St0000`, dead);
      const locked = join(stuck, "locked");
      mkdirSync(locked);
      writeFileSync(join(locked, "frame.jpg"), "x");
      chmodSync(locked, 0o555);
      const other = plant(join(scratch, "tmp"), "hf-render-Ot0000", dead);
      try {
        const result = await run({ global: true });
        expect(result.errors).toHaveLength(1);
        expect(result.removed.map((item) => item.path)).toEqual([other]);
        expect(existsSync(other)).toBe(false);
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );

  it("leaves snapshots alone in a folder that is not a HyperFrames project", async () => {
    writeFileSync(join(project, "index.html"), "<title>my website</title>");
    const snapshots = plant(project, "snapshots");

    const result = await run({ snapshots: true });
    expect(result.alsoReclaimable).toEqual([]);
    expect(existsSync(snapshots)).toBe(true);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "still cleans when the history folder cannot be read",
    async () => {
      const history = join(scratch, "history");
      mkdirSync(history);
      chmodSync(history, 0o000);
      const dead = spawnSync(process.execPath, ["-e", ""]).pid;
      const leftover = plant(join(scratch, "tmp"), "hf-render-Hi0000", dead);
      try {
        const result = await run({ global: true });
        expect(result.errors.length).toBeGreaterThan(0);
        expect(existsSync(leftover)).toBe(false);
      } finally {
        chmodSync(history, 0o755);
      }
    },
  );

  it("lists a leftover once when the project folder is a link to the temp dir", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const leftover = plant(join(scratch, "tmp"), "hf-render-Ln0000", dead);
    symlinkSync(join(scratch, "tmp"), join(scratch, "tmp-link"));

    const result = await cleanLeftovers({
      projectDir: join(scratch, "tmp-link"),
      dryRun: true,
      snapshots: false,
      historyRoot: join(scratch, "history"),
      tempDir: join(scratch, "tmp"),
      debugDir: join(scratch, "debug"),
    });
    expect(result.removed.map((item) => item.path)).toEqual([leftover]);
  });

  it("exits 1 when something could not be read or removed", async () => {
    history.unreadable = true;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await runCommand(cleanCommand, { rawArgs: [project, "--dry-run", "--json"] });
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).errors).toContain("history unreadable");
      expect(consumeCommandResult().exitCode).toBe(1);
    } finally {
      history.unreadable = false;
      log.mockRestore();
    }
  });

  // fails without the fix: the reason is printed as it arrived.
  it("shows control characters in a failure line as text", async () => {
    const esc = String.fromCharCode(27);
    history.unreadable = true;
    history.message = `history od${esc}[2Jd\x07`;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await runCommand(cleanCommand, { rawArgs: [project, "--dry-run"] });
      const printed = log.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(printed).toContain("history od\\x1b[2Jd\\x07");
      expect(printed.replace(new RegExp(`${esc}\\[[0-9;]*m`, "g"), "")).not.toContain(esc);
      expect(printed).not.toContain("\x07");
      expect(consumeCommandResult().exitCode).toBe(1);
    } finally {
      history.unreadable = false;
      history.message = "history unreadable";
      log.mockRestore();
    }
  });

  // fails without the fix: a leftover's path is printed as it is on disk.
  it.skipIf(process.platform === "win32")(
    "shows control characters in a listed path as text",
    async () => {
      const esc = String.fromCharCode(27);
      const odd = join(scratch, `pr-${esc}[2Jd\x07`);
      mkdirSync(odd);
      writeFileSync(join(odd, "index.html"), '<div data-composition-id="main"></div>');
      plant(odd, "snapshots");
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        await runCommand(cleanCommand, { rawArgs: [odd, "--dry-run"] });
        const printed = log.mock.calls.map((call) => call.join(" ")).join("\n");
        expect(printed).toContain("pr-\\x1b[2Jd\\x07");
        expect(printed.replace(new RegExp(`${esc}\\[[0-9;]*m`, "g"), "")).not.toContain(esc);
        expect(printed).not.toContain("\x07");
      } finally {
        consumeCommandResult();
        log.mockRestore();
      }
    },
  );

  it("lists snapshots as reclaimable and removes them only when asked", async () => {
    const snapshots = plant(project, "snapshots");

    const plain = await run();
    expect(plain.alsoReclaimable).toEqual([
      { what: "Snapshots", path: snapshots, bytes: 1000, scope: "project" },
    ]);
    expect(existsSync(snapshots)).toBe(true);

    await run({ snapshots: true });
    expect(existsSync(snapshots)).toBe(false);
  });

  it("treats saved snapshot and check artifacts like snapshots/", async () => {
    const artifacts = join(project, ".hyperframes", "artifacts");
    const snapshots = plant(artifacts, "snapshots");
    const checks = plant(artifacts, "checks");
    const state = join(project, ".hyperframes", "video-state.json");
    writeFileSync(state, "{}");

    const plain = await run();
    expect(plain.alsoReclaimable).toEqual([
      { what: "Snapshots", path: snapshots, bytes: 1000, scope: "project" },
      { what: "Check reports", path: checks, bytes: 1000, scope: "project" },
    ]);
    expect(existsSync(snapshots) && existsSync(checks)).toBe(true);

    await run({ snapshots: true });
    expect(existsSync(snapshots) || existsSync(checks)).toBe(false);
    expect(existsSync(state)).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "does not remove snapshots or checks through a symlinked artifacts folder",
    async () => {
      const outside = join(scratch, "outside");
      const snapshots = plant(outside, "snapshots");
      const checks = plant(outside, "checks");
      mkdirSync(join(project, ".hyperframes"));
      symlinkSync(outside, join(project, ".hyperframes", "artifacts"));

      await run({ snapshots: true });
      expect(existsSync(join(snapshots, "frame_000001.jpg"))).toBe(true);
      expect(existsSync(join(checks, "frame_000001.jpg"))).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not remove snapshots through an artifacts folder linked inside the project",
    async () => {
      const snapshots = plant(join(project, "src"), "snapshots");
      mkdirSync(join(project, ".hyperframes"));
      symlinkSync(join(project, "src"), join(project, ".hyperframes", "artifacts"));

      await run({ snapshots: true });
      expect(existsSync(join(snapshots, "frame_000001.jpg"))).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not remove snapshots or checks through a symlinked .hyperframes folder",
    async () => {
      const outside = join(scratch, "outside");
      const snapshots = plant(join(outside, "artifacts"), "snapshots");
      const checks = plant(join(outside, "artifacts"), "checks");
      symlinkSync(outside, join(project, ".hyperframes"));

      await run({ snapshots: true });
      expect(existsSync(join(snapshots, "frame_000001.jpg"))).toBe(true);
      expect(existsSync(join(checks, "frame_000001.jpg"))).toBe(true);
    },
  );
});
