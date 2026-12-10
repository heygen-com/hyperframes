import { afterEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  _resetSwiftShaderShimCacheForTests,
  prepareSwiftShaderLaunchExecutable,
  resolveSwiftShaderThreadCount,
  usesSwiftShaderArgs,
} from "./swiftShaderThreads.js";
import { BrowserLeasePool, type BrowserLaunchFingerprint } from "./browserLeasePool.js";
import { _createBrowserLaunchFingerprintForTests } from "./browserManager.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeChromeDir(): { dir: string; exe: string } {
  const root = makeTempDir("hf-ss-test-");
  const chromeDir = mkdtempSync(join(root, "bundle-"));
  const exe = join(chromeDir, "chrome-headless-shell");
  writeFileSync(exe, "fake-binary");
  writeFileSync(join(chromeDir, "libvk_swiftshader.so"), "fake-swiftshader");
  writeFileSync(join(chromeDir, "vk_swiftshader_icd.json"), "{}");
  writeFileSync(join(chromeDir, "SwiftShader.ini"), "[Processor]\nThreadCount=99\n");
  return { dir: chromeDir, exe };
}

afterEach(() => {
  _resetSwiftShaderShimCacheForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("usesSwiftShaderArgs", () => {
  it("detects software ANGLE and Vulkan SwiftShader flags", () => {
    expect(usesSwiftShaderArgs(["--use-gl=angle", "--use-angle=swiftshader"])).toBe(true);
    expect(usesSwiftShaderArgs(["--use-vulkan=swiftshader"])).toBe(true);
    expect(usesSwiftShaderArgs(["--use-angle=gl-egl"])).toBe(false);
    expect(usesSwiftShaderArgs([])).toBe(false);
  });
});

describe("resolveSwiftShaderThreadCount", () => {
  it("caps SwiftShader threads to floor(budget / workerCount) on Linux when below default", () => {
    // 6-CPU container on a 32-core host: default SwiftShader uses 16 threads.
    expect(resolveSwiftShaderThreadCount(6, 6, 32, "linux")).toBe(1);
    expect(resolveSwiftShaderThreadCount(3, 6, 32, "linux")).toBe(2);
    expect(resolveSwiftShaderThreadCount(2, 6, 32, "linux")).toBe(3);
    expect(resolveSwiftShaderThreadCount(1, 6, 32, "linux")).toBe(6);
    // 4-CPU cgroup on a 32-core host.
    expect(resolveSwiftShaderThreadCount(4, 4, 32, "linux")).toBe(1);
    expect(resolveSwiftShaderThreadCount(2, 4, 32, "linux")).toBe(2);
    expect(resolveSwiftShaderThreadCount(1, 4, 32, "linux")).toBe(4);
    // Bare 16-core Linux host with 4 workers: 4 < 16.
    expect(resolveSwiftShaderThreadCount(4, 16, 16, "linux")).toBe(4);
  });

  it("omits the cap when SwiftShader default already fits the worker CPU share", () => {
    expect(resolveSwiftShaderThreadCount(1, 16, 16, "linux")).toBeUndefined();
    expect(resolveSwiftShaderThreadCount(2, 32, 32, "linux")).toBeUndefined();
    expect(resolveSwiftShaderThreadCount(1, 4, 4, "linux")).toBeUndefined();
  });

  it("never clamps below 1 thread and is a no-op off Linux", () => {
    expect(resolveSwiftShaderThreadCount(8, 4, 32, "linux")).toBe(1);
    expect(resolveSwiftShaderThreadCount(6, 6, 32, "darwin")).toBeUndefined();
    expect(resolveSwiftShaderThreadCount(6, 6, 32, "win32")).toBeUndefined();
  });
});

describe("prepareSwiftShaderLaunchExecutable", () => {
  it("creates a 0-byte hardlink launcher beside a private SwiftShader.ini without mutating the source dir", () => {
    const { dir, exe } = makeFakeChromeDir();
    const candidateRoot = makeTempDir("hf-ss-cand-");

    const shimExe = prepareSwiftShaderLaunchExecutable(exe, 2, {
      platform: "linux",
      candidateParents: [candidateRoot],
    });
    expect(shimExe).toBeDefined();
    expect(shimExe).not.toBe(exe);

    const shimDir = dirname(shimExe!);
    // Hardlinked binary shares the exact same inode as the real executable (0 bytes copied).
    expect(statSync(shimExe!).ino).toBe(statSync(exe).ino);
    expect(lstatSync(shimExe!).isSymbolicLink()).toBe(false);
    // Sibling SwiftShader libraries are symlinked, and the shim has its own SwiftShader.ini.
    expect(lstatSync(join(shimDir, "libvk_swiftshader.so")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(shimDir, "SwiftShader.ini"), "utf8")).toBe(
      "[Processor]\nThreadCount=2\n",
    );
    // Original browser directory is untouched.
    expect(readFileSync(join(dir, "SwiftShader.ini"), "utf8")).toBe(
      "[Processor]\nThreadCount=99\n",
    );

    // Subsequent calls with the same (exe, threadCount) reuse the cached shim dir.
    const second = prepareSwiftShaderLaunchExecutable(exe, 2, {
      platform: "linux",
      candidateParents: [candidateRoot],
    });
    expect(second).toBe(shimExe);

    // A different threadCount gets an independent shim dir with its own SwiftShader.ini.
    const other = prepareSwiftShaderLaunchExecutable(exe, 1, {
      platform: "linux",
      candidateParents: [candidateRoot],
    });
    expect(other).not.toBe(shimExe);
    expect(readFileSync(join(dirname(other!), "SwiftShader.ini"), "utf8")).toBe(
      "[Processor]\nThreadCount=1\n",
    );

    // Self-heals if the cached shim dir is removed externally.
    rmSync(shimDir, { recursive: true, force: true });
    const rebuilt = prepareSwiftShaderLaunchExecutable(exe, 2, {
      platform: "linux",
      candidateParents: [candidateRoot],
    });
    expect(rebuilt).toBeDefined();
    expect(existsSync(rebuilt!)).toBe(true);
    expect(readFileSync(join(dirname(rebuilt!), "SwiftShader.ini"), "utf8")).toBe(
      "[Processor]\nThreadCount=2\n",
    );
  });

  it("falls back to the original executable when SwiftShader is absent, off Linux, or no candidate succeeds", () => {
    const plainDir = makeTempDir("hf-ss-plain-");
    const plainExe = join(plainDir, "chrome");
    writeFileSync(plainExe, "fake");
    expect(prepareSwiftShaderLaunchExecutable(plainExe, 2, { platform: "linux" })).toBe(plainExe);

    const { exe } = makeFakeChromeDir();
    expect(prepareSwiftShaderLaunchExecutable(exe, 2, { platform: "darwin" })).toBe(exe);
    expect(prepareSwiftShaderLaunchExecutable(exe, undefined, { platform: "linux" })).toBe(exe);
    expect(
      prepareSwiftShaderLaunchExecutable(exe, 2, {
        platform: "linux",
        candidateParents: [join(plainDir, "does-not-exist")],
      }),
    ).toBe(exe);
  });
});

describe("BrowserLeasePool & BrowserLaunchFingerprint swiftShaderThreads integration", () => {
  it("separates pooled browsers with different swiftShaderThreads caps", async () => {
    const launch = vi.fn(async (_fp: Readonly<BrowserLaunchFingerprint>) => ({
      browser: { close: vi.fn(async () => {}) } as never,
      captureMode: "beginframe" as const,
    }));
    const pool = new BrowserLeasePool({
      launch,
      close: async () => {},
      forceClose: () => {},
    });

    const base: BrowserLaunchFingerprint = {
      args: ["--use-angle=swiftshader"],
      executablePath: "/fake/chrome",
      browserTimeoutMs: 30_000,
      protocolTimeoutMs: 30_000,
      requestedCaptureMode: "beginframe",
    };

    const a = await pool.acquire({ ...base, swiftShaderThreads: 4 }, true);
    const b = await pool.acquire({ ...base, swiftShaderThreads: 1 }, true);
    expect(launch).toHaveBeenCalledTimes(2);
    await a.release();
    await b.release();
    await pool.close();
  });

  it("threads swiftShaderWorkerCount into the browser launch fingerprint for SwiftShader args", () => {
    if (process.platform !== "linux") return;
    const fp = _createBrowserLaunchFingerprintForTests(
      ["--use-gl=angle", "--use-angle=swiftshader"],
      { chromePath: "/fake/chrome", swiftShaderWorkerCount: 64 },
    );
    expect(fp.swiftShaderThreads).toBe(1);

    const hwFp = _createBrowserLaunchFingerprintForTests(["--use-gl=angle", "--use-angle=gl-egl"], {
      chromePath: "/fake/chrome",
      swiftShaderWorkerCount: 64,
    });
    expect(hwFp.swiftShaderThreads).toBeUndefined();
  });
});
