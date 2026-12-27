import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  assertFontsInstalled,
  checkDisk,
  extractMajorVersion,
  parseToolVersion,
  resolveRenderBrowser,
  runEnvironmentChecks,
} from "./preflight.js";
import { REFUSED_CHROME_ADVICE } from "@hyperframes/engine/chrome-startup";
import * as manager from "./manager.js";
import * as linuxDeps from "./linuxDeps.js";

const runProcess = vi.hoisted(() => vi.fn());

const fileVersion = vi.hoisted(() => vi.fn<(path: string) => Promise<number | undefined>>());
vi.mock("../utils/windowsFileVersion.js", () => ({ windowsFileVersionMajor: fileVersion }));
vi.mock("../utils/cancellableProcess.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/cancellableProcess.js")>();
  return {
    ...actual,
    runCancellableProcess: (
      command: string,
      args: readonly string[],
      options: { signal?: AbortSignal },
    ) =>
      options.signal
        ? actual.runCancellableProcess(command, args, options)
        : runProcess(command, args, options),
  };
});

describe("runEnvironmentChecks", () => {
  const originalFfmpegPath = process.env.HYPERFRAMES_FFMPEG_PATH;
  const originalFfprobePath = process.env.HYPERFRAMES_FFPROBE_PATH;

  const realPlatform = process.platform;

  beforeEach(() => {
    // The `--version` tests below describe the Unix path; the Windows block sets its own platform.
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    process.env.HYPERFRAMES_FFMPEG_PATH = process.execPath;
    process.env.HYPERFRAMES_FFPROBE_PATH = process.execPath;
    runProcess.mockReset();
    runProcess.mockResolvedValue({ stdout: "ffmpeg version 7.1.1\n", stderr: "" });
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    if (originalFfmpegPath === undefined) delete process.env.HYPERFRAMES_FFMPEG_PATH;
    else process.env.HYPERFRAMES_FFMPEG_PATH = originalFfmpegPath;
    if (originalFfprobePath === undefined) delete process.env.HYPERFRAMES_FFPROBE_PATH;
    else process.env.HYPERFRAMES_FFPROBE_PATH = originalFfprobePath;
  });

  it("returns configured FFmpeg and FFprobe paths when checks pass", async () => {
    const result = await runEnvironmentChecks();

    expect(result.outcomes.find((outcome) => outcome.name === "FFmpeg")?.ok).toBe(true);
    expect(result.outcomes.find((outcome) => outcome.name === "FFprobe")?.ok).toBe(true);
    expect(result.ffmpegPath).toBe(process.execPath);
    expect(result.ffprobePath).toBe(process.execPath);
    expect(result.ffmpegVersionMajor).toBe(7);
    expect(runProcess).toHaveBeenCalledTimes(2);
    expect(runProcess).toHaveBeenCalledWith(
      process.execPath,
      ["-version"],
      expect.objectContaining({ timeoutMs: 60_000 }),
    );
  });

  it("omits ffmpegVersionMajor when the version banner has no parseable number", async () => {
    runProcess.mockResolvedValue({ stdout: "ffmpeg version unknown\n", stderr: "" });

    const result = await runEnvironmentChecks();

    expect(result.ffmpegVersionMajor).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "aborts a blocked render probe and waits for its process tree to exit",
    async () => {
      const testDir = mkdtempSync(join(tmpdir(), "hyperframes-preflight-cancel-"));
      const probePath = join(testDir, "ffmpeg");
      const pidPath = join(testDir, "probe.pid");
      writeFileSync(probePath, `#!/bin/sh\necho $$ > "${pidPath}"\nsleep 30\n`);
      chmodSync(probePath, 0o755);
      process.env.HYPERFRAMES_FFMPEG_PATH = probePath;
      const controller = new AbortController();
      let probePid: number | undefined;

      try {
        const checks = runEnvironmentChecks({ signal: controller.signal });
        const deadline = Date.now() + 2_000;
        while (probePid === undefined && Date.now() < deadline) {
          try {
            // Shell `>` redirection creates (truncates) the file before `echo $$`
            // writes to it — a read can land on that empty window and parse to 0.
            const pid = Number(readFileSync(pidPath, "utf8").trim());
            if (Number.isInteger(pid) && pid > 0) probePid = pid;
          } catch {
            // pid file not created yet
          }
          if (probePid === undefined) await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(probePid).toBeGreaterThan(0);

        controller.abort(new Error("render_cancelled_parent_exited"));
        await expect(checks).rejects.toThrow("render_cancelled_parent_exited");
        expect(() => process.kill(probePid!, 0)).toThrow();
      } finally {
        if (probePid) {
          try {
            process.kill(probePid, "SIGKILL");
          } catch {}
        }
        rmSync(testDir, { recursive: true, force: true });
      }
    },
  );

  it("reports ffprobe as a render-blocking error when the explicit path is missing", async () => {
    process.env.HYPERFRAMES_FFPROBE_PATH = "/missing/ffprobe.exe";

    const result = await runEnvironmentChecks();

    expect(result.outcomes).toContainEqual(
      expect.objectContaining({
        name: "FFprobe",
        ok: false,
        level: "error",
        title: "FFprobe not found",
        code: "ffprobe_not_found",
      }),
    );
    expect(result.ffprobePath).toBeUndefined();
  });

  it("keeps the FFprobe path but blocks readiness when its version probe fails", async () => {
    runProcess
      .mockResolvedValueOnce({ stdout: "ffmpeg version 7.1.1\n" })
      .mockRejectedValueOnce(new Error("cannot execute ffprobe"));

    const result = await runEnvironmentChecks({
      includeBrowser: true,
      browserPath: process.execPath,
    });

    expect(result.browser).toBeDefined();
    expect(result.ffprobePath).toBe(process.execPath);
    expect(result.outcomes.every((check) => check.ok)).toBe(true);
    expect(result.renderToolsReady).toBe(false);
  });

  it.each(["HYPERFRAMES_FFMPEG_PATH", "HYPERFRAMES_FFPROBE_PATH"])(
    "blocks readiness when %s points to a missing file",
    async (name) => {
      process.env[name] = "/missing/binary";
      const result = await runEnvironmentChecks({
        includeBrowser: true,
        browserPath: process.execPath,
      });
      expect(result.browser).toBeDefined();
      expect(result.renderToolsReady).toBe(false);
    },
  );

  it("fails early when an explicit FFmpeg env override points at a missing file", async () => {
    process.env.HYPERFRAMES_FFMPEG_PATH = "/missing/ffmpeg.exe";

    const result = await runEnvironmentChecks();
    const ffmpeg = result.outcomes.find((outcome) => outcome.name === "FFmpeg");

    expect(ffmpeg).toMatchObject({
      ok: false,
      code: "ffmpeg_not_found",
      detail: 'Configured path does not exist: HYPERFRAMES_FFMPEG_PATH="/missing/ffmpeg.exe"',
    });
  });

  it("blocks rendering when the selected FFmpeg binary cannot launch", async () => {
    runProcess.mockImplementation((binaryPath: string) => {
      if (binaryPath !== process.env.HYPERFRAMES_FFMPEG_PATH)
        return Promise.resolve({ stdout: "ffprobe version 7.1.1\n", stderr: "" });
      throw Object.assign(new Error("Command failed with exit code 3221225781"), {
        status: 3221225781,
      });
    });

    const result = await runEnvironmentChecks();
    const ffmpeg = result.outcomes.find((outcome) => outcome.name === "FFmpeg");

    expect(ffmpeg).toMatchObject({
      ok: false,
      level: "error",
      title: "FFmpeg cannot start",
      path: process.execPath,
    });
    expect(ffmpeg?.detail).toContain(process.execPath);
    expect(ffmpeg?.detail).toContain("3221225781");
    expect(result.ffmpegPath).toBeUndefined();
  });

  it.each([
    { error: { code: "ENOENT" }, said: "(ENOENT)" },
    { error: { code: "EACCES" }, said: "(EACCES)" },
    { error: { signal: "SIGKILL" }, said: "(signal SIGKILL)" },
    { error: { code: "ETIMEDOUT", signal: "SIGTERM" }, said: "(ETIMEDOUT)" },
  ])("names how FFmpeg failed to start: $said", async ({ error, said }) => {
    runProcess.mockImplementation((binaryPath: string) => {
      if (binaryPath !== process.env.HYPERFRAMES_FFMPEG_PATH)
        return Promise.resolve({ stdout: "ffprobe version 7.1.1\n", stderr: "" });
      throw Object.assign(new Error("spawn failed"), error);
    });

    const result = await runEnvironmentChecks();
    const ffmpeg = result.outcomes.find((outcome) => outcome.name === "FFmpeg");

    expect(ffmpeg?.detail).toBe(`Failed to run "${process.execPath}" -version ${said}.`);
  });

  // Windows DLL advice only on Windows; elsewhere the platform install hint.
  describe("FFmpeg cannot-start hint is platform-specific", () => {
    const realPlatform = process.platform;

    afterEach(() => {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    });

    it.each([
      {
        platform: "darwin" as const,
        expectedHint:
          "brew install ffmpeg, or without Homebrew point HYPERFRAMES_FFMPEG_PATH and HYPERFRAMES_FFPROBE_PATH at ffmpeg and ffprobe binaries, or add a folder outside the project that holds both to PATH",
      },
      { platform: "sunos" as const, expectedHint: "https://ffmpeg.org/download.html" },
      {
        platform: "win32" as const,
        expectedHint: "Install a working 64-bit FFmpeg build with all required runtime DLLs.",
      },
    ])("gives the $platform cannot-start hint", async ({ platform, expectedHint }) => {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
      runProcess.mockImplementation((binaryPath: string) => {
        if (binaryPath !== process.env.HYPERFRAMES_FFMPEG_PATH)
          return Promise.resolve({ stdout: "ffprobe version 7.1.1\n", stderr: "" });
        throw Object.assign(new Error("cannot execute binary file"), { status: 126 });
      });

      const result = await runEnvironmentChecks();
      const ffmpeg = result.outcomes.find((outcome) => outcome.name === "FFmpeg");

      expect(ffmpeg?.title).toBe("FFmpeg cannot start");
      expect(ffmpeg?.hint).toBe(expectedHint);
    });
  });

  it("validates an explicit browser path without needing browser discovery", async () => {
    const result = await runEnvironmentChecks({
      includeBrowser: true,
      browserPath: process.execPath,
    });

    expect(result.outcomes.find((outcome) => outcome.name === "Chrome")).toMatchObject({
      ok: true,
      path: process.execPath,
      versionMajor: 7,
    });
    expect(result.browserVersionMajor).toBe(7);
    expect(result.browserInstall).toMatchObject({ pathAscii: true });
  });

  describe("on Windows", () => {
    beforeEach(() => {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    });

    it("reads Chrome's version from the file, never from a `--version` run that exits 21", async () => {
      fileVersion.mockResolvedValue(131);
      runProcess.mockImplementation((binaryPath: string, args: string[]) => {
        if (binaryPath === process.execPath && args[0] === "--version")
          throw Object.assign(new Error("exit 21"), { status: 21 });
        return Promise.resolve({ stdout: "ffmpeg version 7.1.1\n", stderr: "" });
      });

      const result = await runEnvironmentChecks({
        includeBrowser: true,
        browserPath: process.execPath,
      });

      expect(result.outcomes.find((outcome) => outcome.name === "Chrome")).toMatchObject({
        ok: true,
        versionMajor: 131,
      });
      expect(runProcess).not.toHaveBeenCalledWith(
        process.execPath,
        ["--version"],
        expect.anything(),
      );
    });

    describe("with the pinned headless shell", () => {
      let shell: string;
      beforeEach(() => {
        shell = join(mkdtempSync(join(tmpdir(), "hf-preflight-")), "chrome-headless-shell.exe");
        writeFileSync(shell, "");
        fileVersion.mockResolvedValue(158);
      });
      afterEach(() => rmSync(dirname(shell), { recursive: true, force: true }));

      const chromeWhen = async (error: Error & { code?: string; status?: number }) => {
        runProcess.mockImplementation((binaryPath: string) => {
          if (binaryPath === shell) return Promise.reject(error);
          return Promise.resolve({ stdout: "ffmpeg version 7.1.1\n", stderr: "" });
        });
        const result = await runEnvironmentChecks({ includeBrowser: true, browserPath: shell });
        return result.outcomes.find((outcome) => outcome.name === "Chrome");
      };

      it.each(["EPERM", "EACCES", "UNKNOWN"])(
        "says Chrome cannot start when Windows refuses it with %s, in the engine's words that callers match",
        async (code) => {
          const refused = Object.assign(new Error(`spawn ${code}`), { code });
          expect(await chromeWhen(refused)).toMatchObject({
            ok: false,
            title: "Chrome cannot start",
            detail: `Windows refused to start the browser at ${shell} (spawn ${code}).`,
            hint: REFUSED_CHROME_ADVICE,
          });
        },
      );

      it("takes a start that times out as a start", async () => {
        const slow = Object.assign(new Error("Process timed out after 60000 ms"), {
          code: "ETIMEDOUT",
          killed: true,
        });
        expect(await chromeWhen(slow)).toMatchObject({ ok: true, versionMajor: 158 });
      });

      it("takes a start that ends with an exit code as a start", async () => {
        const exited = Object.assign(new Error("exit 21"), { status: 21 });
        expect(await chromeWhen(exited)).toMatchObject({ ok: true, versionMajor: 158 });
      });
    });

    it("still reports Chrome usable when its version cannot be read", async () => {
      fileVersion.mockResolvedValue(undefined);
      runProcess.mockResolvedValue({ stdout: "ffmpeg version 7.1.1\n", stderr: "" });

      const result = await runEnvironmentChecks({
        includeBrowser: true,
        browserPath: process.execPath,
      });

      const chrome = result.outcomes.find((outcome) => outcome.name === "Chrome");
      expect(chrome?.ok).toBe(true);
      expect(chrome?.versionMajor).toBeUndefined();
    });
  });

  it("reports Chrome as not found (no throw) when render's lookup refuses", async () => {
    const spy = vi.spyOn(manager, "findRenderBrowser").mockRejectedValue(
      Object.assign(new Error("ENOTDIR: not a directory, scandir 'chrome-headless-shell'"), {
        code: "ENOTDIR",
      }),
    );

    try {
      const result = await runEnvironmentChecks({ includeBrowser: true });

      expect(result.outcomes.find((outcome) => outcome.name === "Chrome")).toMatchObject({
        ok: false,
        title: "Chrome not found",
        code: "chrome_not_found",
        detail: "ENOTDIR: not a directory, scandir 'chrome-headless-shell'",
      });
      expect(result.outcomes.find((outcome) => outcome.name === "Chrome")?.hint).toBeUndefined();
      expect(result.browser).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    { failure: { status: 133, signal: "SIGTRAP" }, detail: "SIGTRAP" },
    { failure: { code: "EACCES" }, detail: "EACCES" },
    { failure: { code: "ETIMEDOUT", signal: "SIGKILL" }, detail: "ETIMEDOUT" },
  ])("rejects an existing browser that fails --version: $detail", async ({ failure, detail }) => {
    runProcess.mockImplementation((_path, args) => {
      if (args[0] === "--version") throw Object.assign(new Error("cannot execute"), failure);
      return Promise.resolve({ stdout: "ffmpeg version 7.1.1\n", stderr: "" });
    });
    const findBrowser = vi.spyOn(manager, "findRenderBrowser").mockResolvedValue({
      executablePath: process.execPath,
      source: "cache",
    });
    try {
      for (const browserPath of [undefined, process.execPath]) {
        const result = await runEnvironmentChecks({ includeBrowser: true, browserPath });
        const chrome = result.outcomes.find((outcome) => outcome.name === "Chrome");
        expect(chrome).toMatchObject({ ok: false, level: "error", title: "Chrome cannot start" });
        expect(chrome?.detail).toContain(detail);
        expect(result.browser).toBeUndefined();
      }
      expect(runProcess).toHaveBeenCalledWith(
        process.execPath,
        ["--version"],
        expect.objectContaining({
          timeoutMs: 60_000,
          maxBufferBytes: 64 * 1024,
        }),
      );
    } finally {
      findBrowser.mockRestore();
    }
  });

  it("says render will download Chrome when render's own lookup finds none, never naming another Chrome", async () => {
    const lookup = vi.spyOn(manager, "findRenderBrowser").mockResolvedValue(undefined);
    try {
      const result = await runEnvironmentChecks({ includeBrowser: true });

      expect(result.outcomes.find((outcome) => outcome.name === "Chrome")).toEqual({
        name: "Chrome",
        ok: true,
        level: "warn",
        detail: `Not downloaded yet: render downloads chrome-headless-shell ${manager.managedChromeVersion()} first.`,
        hint: "Run: npx hyperframes browser ensure",
      });
      expect(result.browser).toBeUndefined();
      expect(result.renderToolsReady).toBe(false);
    } finally {
      lookup.mockRestore();
    }
  });

  it("fails the Chrome check naming a configured browser path that does not exist", async () => {
    vi.stubEnv("HYPERFRAMES_BROWSER_PATH", "/nope/chrome");
    try {
      const result = await runEnvironmentChecks({ includeBrowser: true });

      expect(result.renderToolsReady).toBe(false);
      expect(result.outcomes.find((outcome) => outcome.name === "Chrome")).toMatchObject({
        ok: false,
        code: "chrome_not_found",
        detail:
          "HYPERFRAMES_BROWSER_PATH is set to /nope/chrome, which does not exist. Fix the path or unset it.",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports the render tools ready with a working cached Chrome", async () => {
    const lookup = vi.spyOn(manager, "findRenderBrowser").mockResolvedValue({
      executablePath: process.execPath,
      source: "cache",
    });
    try {
      const result = await runEnvironmentChecks({ includeBrowser: true });
      expect(result.renderToolsReady).toBe(true);
    } finally {
      lookup.mockRestore();
    }
  });

  it("reports an explicit missing browser path before render starts", async () => {
    const result = await runEnvironmentChecks({
      includeBrowser: true,
      browserPath: "/missing/chrome-headless-shell.exe",
    });

    expect(result.outcomes.find((outcome) => outcome.name === "Chrome")).toMatchObject({
      ok: false,
      title: "Chrome not found",
      code: "chrome_not_found",
    });
  });
});

describe("runEnvironmentChecks — Chrome shared libraries (Linux/WSL)", () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    runProcess.mockReset();
    runProcess.mockImplementation((command: string) =>
      Promise.resolve({ stdout: command === "fc-list" ? FONT_FILES : "", stderr: "" }),
    );
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    vi.restoreAllMocks();
  });

  it("downgrades a found Chrome to a render-blocking error when libs are missing", async () => {
    vi.spyOn(manager, "findRenderBrowser").mockResolvedValue({
      executablePath: process.execPath,
      source: "cache",
    });
    runProcess.mockImplementation((_command, args) =>
      Promise.resolve({
        stdout:
          args[0] === "--version" ? "" : "libnss3.so => not found\nlibatk-1.0.so.0 => not found\n",
        stderr: "",
      }),
    );
    vi.spyOn(linuxDeps, "detectLinuxDistro").mockReturnValue({
      family: "debian",
      id: "ubuntu",
      prettyName: "Ubuntu 22.04.3 LTS",
      isWsl: true,
    });

    const result = await runEnvironmentChecks({ includeBrowser: true });
    const chrome = result.outcomes.find((o) => o.name === "Chrome");

    expect(chrome).toMatchObject({
      ok: false,
      level: "error",
      title: "Chrome cannot launch (missing system libraries)",
    });
    expect(chrome?.detail).toContain("WSL");
    expect(chrome?.detail).toContain("libnss3.so");
    expect(chrome?.hint).toContain("apt-get install -y");
    expect(chrome?.hint).toContain("libnss3");
    // A lib-broken Chrome must NOT be handed to the render pipeline as usable.
    expect(result.browser).toBeUndefined();
  });

  it("keeps Chrome ok when the shared-lib probe passes", async () => {
    vi.spyOn(manager, "findRenderBrowser").mockResolvedValue({
      executablePath: process.execPath,
      source: "system",
    });

    const result = await runEnvironmentChecks({ includeBrowser: true });
    expect(result.outcomes.find((o) => o.name === "Chrome")).toMatchObject({ ok: true });
    expect(result.browser?.executablePath).toBe(process.execPath);
  });

  it("keeps Chrome ok when the probe is inconclusive (no ldd)", async () => {
    vi.spyOn(manager, "findRenderBrowser").mockResolvedValue({
      executablePath: process.execPath,
      source: "system",
    });
    runProcess.mockImplementation((_command, args) => {
      if (args[0] === "--version") return Promise.resolve({ stdout: "", stderr: "" });
      throw new Error("ldd unavailable");
    });

    const result = await runEnvironmentChecks({ includeBrowser: true });
    expect(result.outcomes.find((o) => o.name === "Chrome")).toMatchObject({ ok: true });
  });

  it("resolveRenderBrowser returns the browser the render check found", async () => {
    vi.spyOn(manager, "findRenderBrowser").mockResolvedValue({
      executablePath: process.execPath,
      source: "system",
    });
    await expect(resolveRenderBrowser()).resolves.toMatchObject({
      executablePath: process.execPath,
    });
  });

  it("resolveRenderBrowser refuses with the Chrome check's own message when none resolves", async () => {
    vi.spyOn(manager, "findRenderBrowser").mockResolvedValue(undefined);
    await expect(resolveRenderBrowser()).rejects.toThrow(
      /Not downloaded yet: render downloads chrome-headless-shell.*npx hyperframes browser ensure/,
    );
  });
});

const FONT_FILES = "/usr/share/fonts/DejaVuSans.ttf\n/usr/share/fonts/DejaVuSerif.ttf\n";

describe("runEnvironmentChecks — fonts (Linux)", () => {
  const originalPlatform = process.platform;
  const fontsListing = (fcList: () => Promise<{ stdout: string; stderr: string }>) =>
    runProcess.mockImplementation((command: string) =>
      command === "fc-list" ? fcList() : Promise.resolve({ stdout: "", stderr: "" }),
    );

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    runProcess.mockReset();
    vi.spyOn(manager, "findRenderBrowser").mockResolvedValue({
      executablePath: process.execPath,
      source: "system",
    });
    vi.spyOn(linuxDeps, "detectLinuxDistro").mockReturnValue({
      family: "debian",
      id: "debian",
      prettyName: "Debian GNU/Linux 12 (bookworm)",
      isWsl: false,
    });
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    vi.restoreAllMocks();
  });

  it("refuses to render when fontconfig lists no fonts", async () => {
    fontsListing(() => Promise.resolve({ stdout: "", stderr: "" }));

    const result = await runEnvironmentChecks({ includeBrowser: true });

    expect(result.outcomes.find((o) => o.name === "Fonts")).toMatchObject({
      ok: false,
      level: "error",
      code: "fonts_missing",
      title: "No fonts installed",
      hint: expect.stringContaining("apt-get install -y fonts-dejavu-core"),
    });
    expect(runProcess).toHaveBeenCalledWith("fc-list", [":", "file"], expect.anything());
  });

  it("reports the font count when fonts are installed", async () => {
    fontsListing(() => Promise.resolve({ stdout: FONT_FILES, stderr: "" }));

    const result = await runEnvironmentChecks({ includeBrowser: true });

    expect(result.outcomes.find((o) => o.name === "Fonts")).toMatchObject({
      ok: true,
      level: "ok",
      detail: "2 fonts",
    });
  });

  it("warns without failing when fc-list cannot run", async () => {
    fontsListing(() =>
      Promise.reject(Object.assign(new Error("spawn fc-list ENOENT"), { code: "ENOENT" })),
    );

    const result = await runEnvironmentChecks({ includeBrowser: true });

    expect(result.outcomes.find((o) => o.name === "Fonts")).toMatchObject({
      ok: true,
      level: "warn",
    });
    expect(result.browser?.executablePath).toBe(process.execPath);
  });

  it("says the font count timed out instead of calling fc-list missing", async () => {
    fontsListing(() =>
      Promise.reject(
        Object.assign(new Error("Process timed out after 5000 ms"), { code: "ETIMEDOUT" }),
      ),
    );

    const result = await runEnvironmentChecks({ includeBrowser: true });

    expect(result.outcomes.find((o) => o.name === "Fonts")).toMatchObject({
      ok: true,
      level: "warn",
      detail: expect.stringContaining("timed out"),
    });
  });

  it("skips the font count when Chrome already failed, so Chrome's refusal stays the one reported", async () => {
    runProcess.mockImplementation((command: string) =>
      Promise.resolve({
        stdout: command === "ldd" ? "libnss3.so => not found\n" : "",
        stderr: "",
      }),
    );

    const result = await runEnvironmentChecks({ includeBrowser: true });

    expect(result.outcomes.find((o) => o.name === "Chrome")?.ok).toBe(false);
    expect(result.outcomes.find((o) => o.name === "Fonts")).toBeUndefined();
    expect(runProcess).not.toHaveBeenCalledWith("fc-list", expect.anything(), expect.anything());
    await expect(resolveRenderBrowser()).rejects.toThrow(/missing system libraries/);
  });

  it("does not count fonts off Linux", async () => {
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    fontsListing(() => Promise.resolve({ stdout: "", stderr: "" }));

    const result = await runEnvironmentChecks({ includeBrowser: true });

    expect(result.outcomes.find((o) => o.name === "Fonts")).toBeUndefined();
    expect(runProcess).not.toHaveBeenCalledWith("fc-list", expect.anything(), expect.anything());
  });

  it("resolveRenderBrowser refuses a Studio render when no fonts are installed", async () => {
    fontsListing(() => Promise.resolve({ stdout: "", stderr: "" }));

    await expect(resolveRenderBrowser()).rejects.toThrow(
      /No fonts installed: fontconfig lists no fonts.*fonts-dejavu-core/,
    );
  });

  it("assertFontsInstalled refuses check and snapshot the way render refuses", async () => {
    fontsListing(() => Promise.resolve({ stdout: "", stderr: "" }));

    await expect(assertFontsInstalled()).rejects.toThrow(
      /No fonts installed: fontconfig lists no fonts.*fonts-dejavu-core/,
    );
  });

  it("assertFontsInstalled passes when fonts are installed", async () => {
    fontsListing(() => Promise.resolve({ stdout: FONT_FILES, stderr: "" }));

    await expect(assertFontsInstalled()).resolves.toBeUndefined();
  });

  it("assertFontsInstalled does not refuse when fc-list cannot run", async () => {
    fontsListing(() =>
      Promise.reject(Object.assign(new Error("spawn fc-list ENOENT"), { code: "ENOENT" })),
    );

    await expect(assertFontsInstalled()).resolves.toBeUndefined();
  });

  it("assertFontsInstalled does not count fonts off Linux", async () => {
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    fontsListing(() => Promise.resolve({ stdout: "", stderr: "" }));

    await expect(assertFontsInstalled()).resolves.toBeUndefined();
    expect(runProcess).not.toHaveBeenCalledWith("fc-list", expect.anything(), expect.anything());
  });
});

describe("parseToolVersion", () => {
  it("extracts ffprobe versions with Windows build suffixes", () => {
    expect(parseToolVersion("ffprobe version 7.1.1-essentials_build-www.gyan.dev Copyright")).toBe(
      "ffprobe 7.1.1-essentials_build-www.gyan.dev",
    );
  });

  it("keeps the n prefix of release-branch builds", () => {
    expect(parseToolVersion("ffmpeg version n8.0.1-66-g27b8d1a017-20260228 Copyright")).toBe(
      "ffmpeg n8.0.1-66-g27b8d1a017-20260228",
    );
  });
});

describe("extractMajorVersion", () => {
  it("reads the major from an ffmpeg banner", () => {
    expect(extractMajorVersion("ffmpeg version 7.1.1-essentials_build")).toBe(7);
  });

  it("reads the major from a release-branch build with an n prefix", () => {
    expect(
      extractMajorVersion("ffmpeg version n8.0.1-66-g27b8d1a017-20260228 Copyright (c) 2000-2025"),
    ).toBe(8);
    expect(extractMajorVersion("ffmpeg version n7.1.3-46-g957b06a788-20260430")).toBe(7);
  });

  it("reads the major from a Chrome/HeadlessShell banner", () => {
    expect(extractMajorVersion("Google Chrome 119.0.6045.105")).toBe(119);
    expect(extractMajorVersion("HeadlessShell 119.0.6045.199")).toBe(119);
  });

  it("returns undefined when no X.Y-shaped number is present", () => {
    expect(extractMajorVersion("ffmpeg version unknown")).toBeUndefined();
    expect(extractMajorVersion("")).toBeUndefined();
  });
});

describe("checkDisk", () => {
  it("checks the requested render volume", () => {
    const freeDiskMb = vi.fn(() => 512);

    expect(checkDisk("/external/render-output", freeDiskMb)).toMatchObject({
      ok: false,
      detail: "0.5 GB free at /external/render-output",
    });
    expect(freeDiskMb).toHaveBeenCalledWith("/external/render-output");
  });
});
