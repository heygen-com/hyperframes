import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PINNED_SHELL_DIGESTS,
  chromeMajorCeiling,
  exceedsChromeCeiling,
  headlessShellDigest,
  isPinnedHeadlessShell,
  managedChromeVersion,
  shellStarts,
} from "./chromeHostCeiling.js";

describe("chromeMajorCeiling", () => {
  it.each([
    ["darwin", "21.6.0", 150],
    ["darwin", "22.1.0", undefined],
    ["linux", "21.0.0", undefined],
    ["win32", "10.0.19045", undefined],
  ])("%s %s -> %s", (platform, release, expected) => {
    expect(chromeMajorCeiling(platform, release)).toBe(expected);
  });
});

describe("exceedsChromeCeiling", () => {
  it.each([
    ["mac-152.0.7977.30", 150, true],
    ["mac_arm-150.0.7871.124", 150, false],
    ["151.0.1.2", 150, true],
    ["mac-152.0.7977.30", undefined, false],
  ])("%s with ceiling %s -> %s", (name, ceiling, expected) => {
    expect(exceedsChromeCeiling(name, ceiling)).toBe(expected);
  });
});

describe.skipIf(process.platform === "win32")("shellStarts", () => {
  it("returns at its timeout even when the shell ignores SIGTERM", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-shell-probe-"));
    const binary = join(dir, "shell.sh");
    writeFileSync(binary, "#!/bin/sh\ntrap '' TERM\nsleep 6\n");
    chmodSync(binary, 0o755);
    const started = Date.now();
    try {
      expect(shellStarts(binary, 300)).toBe(false);
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("isPinnedHeadlessShell", () => {
  let cache: string;
  beforeEach(() => {
    cache = mkdtempSync(join(tmpdir(), "hf-shell-verdicts-"));
    vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.doUnmock("node:fs");
    vi.resetModules();
    rmSync(cache, { recursive: true, force: true });
  });

  /** A new process's view of the module, with the folder's digest pinned or not, counting files it opens to hash. */
  async function freshRun(folder: string, digest: string | undefined) {
    vi.resetModules();
    const opened: string[] = [];
    vi.doMock("node:fs", async (load) => {
      const fs = await load<typeof import("node:fs")>();
      const openSync = ((path: string, ...rest: unknown[]) => {
        if (String(path).startsWith(folder)) opened.push(String(path));
        return (fs.openSync as (...args: unknown[]) => number)(path, ...rest);
      }) as typeof fs.openSync;
      return { ...fs, default: { ...fs, openSync }, openSync };
    });
    const run = await import("./chromeHostCeiling");
    if (digest) (run.PINNED_SHELL_DIGESTS[managedChromeVersion("linux")] as string[]).push(digest);
    return { run, opened };
  }

  /** Files written just now are racily clean, so no verdict is kept until the clock has moved past them. */
  function afterTheRacyWindow(): void {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 10_000);
  }

  function shellFolder(): { folder: string; shell: string } {
    const folder = mkdtempSync(join(tmpdir(), "hf-pinned-shell-"));
    mkdirSync(join(folder, "locales"));
    writeFileSync(join(folder, "chrome-headless-shell"), "the build");
    writeFileSync(join(folder, "libEGL.so"), "a library it loads");
    writeFileSync(join(folder, "locales", "en-US.pak"), "strings");
    return { folder, shell: join(folder, "chrome-headless-shell") };
  }

  it("has digests for every build a host may be given", () => {
    for (const version of [
      managedChromeVersion("linux"),
      managedChromeVersion("darwin", "21.6.0"),
    ]) {
      expect(PINNED_SHELL_DIGESTS[version]?.length).toBeGreaterThan(0);
    }
  });

  it("uses a shell only while every file in its folder matches a pinned build", () => {
    const { folder, shell } = shellFolder();
    const pinned = PINNED_SHELL_DIGESTS[managedChromeVersion("linux")] as string[];
    try {
      pinned.push(headlessShellDigest(folder) ?? "");
      expect(isPinnedHeadlessShell(shell)).toBe(true);
      // Chrome's own logs may appear while it runs.
      writeFileSync(join(folder, "chrome_debug.log"), "log");
      expect(isPinnedHeadlessShell(shell)).toBe(true);
      // The library beside the shell changes, size kept: still refused.
      writeFileSync(join(folder, "libEGL.so"), "a library it LOADS");
      expect(isPinnedHeadlessShell(shell)).toBe(false);
    } finally {
      pinned.pop();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("refuses a pinned folder once a file is added to it", () => {
    const { folder, shell } = shellFolder();
    const pinned = PINNED_SHELL_DIGESTS[managedChromeVersion("linux")] as string[];
    try {
      pinned.push(headlessShellDigest(folder) ?? "");
      writeFileSync(join(folder, "libvulkan.so.1"), "planted");
      expect(isPinnedHeadlessShell(shell)).toBe(false);
    } finally {
      pinned.pop();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  /** Guards the speed-up: a later run must not rehash an unchanged pinned folder it already checked. */
  it("reuses a pinned verdict saved by an earlier run while the folder is unchanged", async () => {
    const { folder, shell } = shellFolder();
    try {
      const digest = headlessShellDigest(folder);
      afterTheRacyWindow();
      const first = await freshRun(folder, digest);
      expect(first.run.isPinnedHeadlessShell(shell)).toBe(true);
      expect(first.opened.length).toBeGreaterThan(0);
      const second = await freshRun(folder, digest);
      expect(second.run.isPinnedHeadlessShell(shell)).toBe(true);
      expect(second.opened).toEqual([]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  /** Guards against trusting a saved verdict after a same-size file swap moved the folder's stamps. */
  it("rehashes and refuses once a file changes after the verdict was saved", async () => {
    const { folder, shell } = shellFolder();
    try {
      const digest = headlessShellDigest(folder);
      afterTheRacyWindow();
      expect((await freshRun(folder, digest)).run.isPinnedHeadlessShell(shell)).toBe(true);
      writeFileSync(join(folder, "libEGL.so"), "a library it LOADS");
      vi.setSystemTime(Date.now() + 10_000);
      const later = await freshRun(folder, digest);
      expect(later.run.isPinnedHeadlessShell(shell)).toBe(false);
      expect(later.opened.length).toBeGreaterThan(0);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  /** Guards against a saved verdict outliving its build being dropped from the pinned list. */
  it("refuses a saved verdict whose digest is no longer pinned", async () => {
    const { folder, shell } = shellFolder();
    try {
      const digest = headlessShellDigest(folder);
      afterTheRacyWindow();
      expect((await freshRun(folder, digest)).run.isPinnedHeadlessShell(shell)).toBe(true);
      expect((await freshRun(folder, undefined)).run.isPinnedHeadlessShell(shell)).toBe(false);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  /** Guards against a damaged or shared saved file skipping the hash: either one means a full check. */
  it.skipIf(process.platform === "win32")(
    "hashes again when the saved file is damaged or writable by others",
    async () => {
      const { folder, shell } = shellFolder();
      const saved = join(cache, "chrome", "pinned-shells.json");
      try {
        const digest = headlessShellDigest(folder);
        afterTheRacyWindow();
        expect((await freshRun(folder, digest)).run.isPinnedHeadlessShell(shell)).toBe(true);
        const good = readFileSync(saved, "utf8");
        writeFileSync(saved, "{not json");
        const damaged = await freshRun(folder, digest);
        expect(damaged.run.isPinnedHeadlessShell(shell)).toBe(true);
        expect(damaged.opened.length).toBeGreaterThan(0);
        writeFileSync(saved, good);
        chmodSync(saved, 0o666);
        const shared = await freshRun(folder, digest);
        expect(shared.run.isPinnedHeadlessShell(shell)).toBe(true);
        expect(shared.opened.length).toBeGreaterThan(0);
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")("refuses a folder with a link in it", () => {
    const { folder, shell } = shellFolder();
    try {
      symlinkSync(join(folder, "libEGL.so"), join(folder, "libGLESv2.so"));
      expect(headlessShellDigest(folder)).toBeUndefined();
      expect(isPinnedHeadlessShell(shell)).toBe(false);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
