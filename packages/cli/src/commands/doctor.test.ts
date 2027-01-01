import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { ExecFileSyncOptions } from "node:child_process";
import { pathToFileURL } from "node:url";
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import { optionalPackageDir } from "../utils/optionalPackages.js";
import {
  TESTED_FFMPEG_VERSION,
  buildDoctorReport,
  ffmpegDoctorDetail,
  checkDocker,
  checkDockerRunning,
  checkFramesCache,
  checkOptionalPackage,
  redactHome,
  parseToolVersion,
  type CheckOutcome,
} from "./doctor.js";

// ── Fixtures ────────────────────────────────────────────────────────────────

const OUTCOMES_ALL_OK: CheckOutcome[] = [
  { name: "Version", ok: true, detail: "0.4.4 (latest)" },
  { name: "Node.js", ok: true, detail: "v22.0.0 (darwin arm64)" },
  { name: "FFmpeg", ok: true, detail: "ffmpeg version 8.1" },
];

const OUTCOMES_WITH_FAILURE: CheckOutcome[] = [
  { name: "Version", ok: true, detail: "0.4.4 (latest)" },
  {
    name: "Docker",
    ok: false,
    detail: "Not found",
    hint: "https://docs.docker.com/get-docker/",
  },
];

describe("redactHome", () => {
  const originalHome = process.env["HOME"];
  const originalUserProfile = process.env["USERPROFILE"];

  afterEach(() => {
    if (originalHome !== undefined) process.env["HOME"] = originalHome;
    else delete process.env["HOME"];
    if (originalUserProfile !== undefined) process.env["USERPROFILE"] = originalUserProfile;
    else delete process.env["USERPROFILE"];
  });

  it("replaces HOME paths with the literal $HOME", () => {
    process.env["HOME"] = "/Users/alice";
    delete process.env["USERPROFILE"];
    expect(redactHome("system: /Users/alice/Library/Caches/chrome")).toBe(
      "system: $HOME/Library/Caches/chrome",
    );
  });

  it("replaces all occurrences, not just the first", () => {
    process.env["HOME"] = "/home/bob";
    delete process.env["USERPROFILE"];
    expect(redactHome("/home/bob/a and /home/bob/b")).toBe("$HOME/a and $HOME/b");
  });

  it("falls back to USERPROFILE when HOME is unset (Windows)", () => {
    delete process.env["HOME"];
    process.env["USERPROFILE"] = "C:\\Users\\carol";
    expect(redactHome("C:\\Users\\carol\\AppData")).toBe("$HOME\\AppData");
  });

  it("is a no-op when neither HOME nor USERPROFILE is set", () => {
    delete process.env["HOME"];
    delete process.env["USERPROFILE"];
    expect(redactHome("/Users/someone/path")).toBe("/Users/someone/path");
  });

  it("leaves strings without HOME unchanged", () => {
    process.env["HOME"] = "/Users/alice";
    expect(redactHome("brew install ffmpeg")).toBe("brew install ffmpeg");
  });
});

describe("Docker checks", () => {
  const dockerName = process.platform === "win32" ? "docker.exe" : "docker";

  type RunFile = (file: string, args: string[], options: ExecFileSyncOptions) => string;

  function dir(prefix: string): string {
    const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    onTestFinished(() => rmSync(path, { recursive: true, force: true }));
    return path;
  }

  function projectWithDocker(): { projectBin: string; projectDocker: string } {
    const project = dir("hf-doctor-project-");
    const projectBin = join(project, "node_modules", ".bin");
    mkdirSync(projectBin, { recursive: true });
    const projectDocker = join(projectBin, dockerName);
    writeFileSync(projectDocker, "#!/bin/sh\n", { mode: 0o755 });
    vi.spyOn(process, "cwd").mockReturnValue(project);
    onTestFinished(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });
    return { projectBin, projectDocker };
  }

  it("runs docker by its absolute path from a folder outside the project, with no shell", () => {
    const { projectBin } = projectWithDocker();
    const outside = dir("hf-doctor-bin-");
    const docker = join(outside, dockerName);
    writeFileSync(docker, "#!/bin/sh\n", { mode: 0o755 });
    vi.stubEnv("PATH", [projectBin, outside].join(delimiter));
    const run = vi.fn<RunFile>(() => "Docker version 27.0.0\n");

    expect(checkDocker(undefined, run)).toEqual({ ok: true, detail: "Docker version 27.0.0" });
    expect(checkDockerRunning(undefined, run)).toEqual({ ok: true, detail: "Running" });

    expect(run.mock.calls.map(([file, args]) => [file, args])).toEqual([
      [docker, ["--version"]],
      [docker, ["info"]],
    ]);
    for (const [, , options] of run.mock.calls) expect(options).not.toHaveProperty("shell");
  });

  it("reports a docker found only inside the project as missing and says it was skipped", () => {
    const { projectBin, projectDocker } = projectWithDocker();
    vi.stubEnv("PATH", [projectBin, "."].join(delimiter));
    const run = vi.fn<RunFile>(() => "");

    const result = checkDocker(undefined, run);

    expect(result.ok).toBe(false);
    expect(result.detail).toBe("Not found");
    expect(result.hint).toContain(projectDocker);
    expect(result.hint).toContain("outside the project");
    expect(result.hint).toContain("https://docs.docker.com/get-docker/");
    expect(checkDockerRunning(undefined, run)).toMatchObject({ ok: false, detail: "Not running" });
    expect(run).not.toHaveBeenCalled();
  });

  it("keeps the plain install hint when there is no docker anywhere", () => {
    vi.spyOn(process, "cwd").mockReturnValue(dir("hf-doctor-empty-"));
    onTestFinished(() => {
      vi.restoreAllMocks();
    });

    expect(checkDocker(() => undefined)).toEqual({
      ok: false,
      detail: "Not found",
      hint: "https://docs.docker.com/get-docker/",
    });
  });
});

describe("parseToolVersion", () => {
  it("extracts ffmpeg version from full copyright line", () => {
    expect(
      parseToolVersion("ffmpeg version 8.1.1 Copyright (c) 2000-2026 the FFmpeg developers"),
    ).toBe("ffmpeg 8.1.1");
  });

  it("extracts ffprobe version from full copyright line", () => {
    expect(
      parseToolVersion("ffprobe version 8.1.1 Copyright (c) 2007-2026 the FFmpeg developers"),
    ).toBe("ffprobe 8.1.1");
  });

  it("handles Windows gyan.dev builds with suffix", () => {
    expect(
      parseToolVersion(
        "ffmpeg version 7.1.1-essentials_build-www.gyan.dev Copyright (c) 2000-2024",
      ),
    ).toBe("ffmpeg 7.1.1-essentials_build-www.gyan.dev");
  });

  it("returns trimmed input when pattern does not match", () => {
    expect(parseToolVersion("  some unrecognized output  ")).toBe("some unrecognized output");
  });
});

describe("checkArchiveExtractor", () => {
  it("reports a missing unzip dependency on non-Windows hosts", async () => {
    const doctor = await import("./doctor.js");
    expect(doctor).toHaveProperty("checkArchiveExtractor");
    const result = doctor.checkArchiveExtractor("linux", () => false);

    expect(result).toEqual({
      ok: false,
      detail: "Not found",
      hint: "Install unzip so HyperFrames can extract its managed Chrome download.",
    });
  });

  it("accepts unzip on non-Windows hosts", async () => {
    const { checkArchiveExtractor } = await import("./doctor.js");
    expect(checkArchiveExtractor("darwin", (command) => command === "unzip")).toEqual({
      ok: true,
      detail: "unzip",
    });
  });

  it("uses the built-in Windows extraction path", async () => {
    const { checkArchiveExtractor } = await import("./doctor.js");
    expect(checkArchiveExtractor("win32", () => false)).toEqual({
      ok: true,
      detail: "Built into Windows",
    });
  });
});

describe("buildDoctorReport", () => {
  it("emits the locked schema shape", () => {
    const report = buildDoctorReport(OUTCOMES_ALL_OK);

    expect(report).toMatchObject({
      ok: expect.any(Boolean),
      renderReady: expect.any(Boolean),
      platform: expect.any(String),
      arch: expect.any(String),
      checks: expect.any(Array),
      _meta: expect.objectContaining({
        version: expect.any(String),
        updateAvailable: expect.any(Boolean),
      }),
    });

    // Top-level keys are exactly these — any accidental addition or rename
    // should force an explicit update to this test + PR review.
    expect(Object.keys(report).sort()).toEqual([
      "_meta",
      "arch",
      "checks",
      "ok",
      "platform",
      "renderReady",
      "warnings",
    ]);
  });

  it("reports ok=true when all checks pass", () => {
    expect(buildDoctorReport(OUTCOMES_ALL_OK).ok).toBe(true);
  });

  it("distinguishes a pending browser download from a ready local render", () => {
    const checks = [
      ...OUTCOMES_ALL_OK,
      { name: "Disk", ok: true, detail: "4 GB free" },
      { name: "FFprobe", ok: true, detail: "ffprobe 8.1" },
      { name: "Chrome", ok: true, detail: "Download pending" },
    ];
    expect(buildDoctorReport(checks, { renderToolsReady: false, redact: true })).toMatchObject({
      ok: true,
      renderReady: false,
    });
  });

  it.each(["Memory", "Disk"])("blocks readiness when the required %s check fails", (name) => {
    const report = buildDoctorReport(
      [...OUTCOMES_ALL_OK, { name, ok: false, detail: "0.5 GB available" }],
      { renderToolsReady: true },
    );
    expect(report).toMatchObject({ ok: false, renderReady: false });
  });

  it("reports ok=false when any required check fails", () => {
    expect(buildDoctorReport(OUTCOMES_WITH_FAILURE).ok).toBe(false);
    expect(buildDoctorReport(OUTCOMES_WITH_FAILURE).warnings).toEqual([]);
  });

  // fails without the fix: an update available or Docker missing turned the whole report ok:false.
  it("keeps ok=true when only optional checks fail, and names them in warnings", () => {
    const report = buildDoctorReport(
      [
        { name: "Version", ok: false, detail: "0.4.4 → 0.4.5 available", optional: true },
        { name: "Node.js", ok: true, detail: "v22.0.0 (darwin arm64)" },
        { name: "Docker", ok: false, detail: "Not found", optional: true },
        { name: "TTS (Kokoro)", ok: true, detail: "Kokoro deps installed", optional: true },
        { name: "Chrome", ok: true, detail: "cache: /bin/chrome" },
      ],
      { renderToolsReady: true, redact: true },
    );
    expect(report.ok).toBe(true);
    expect(report.renderReady).toBe(true);
    expect(report.warnings).toEqual(["Version", "Docker"]);
    expect(report.checks[2]).toMatchObject({ name: "Docker", optional: true });
    expect("optional" in report.checks[1]!).toBe(false);
  });

  it("keeps optional on a check through redaction", () => {
    const report = buildDoctorReport(
      [{ name: "Docker", ok: false, detail: "Not found", optional: true }],
      { redact: true },
    );
    expect(report.checks[0]?.optional).toBe(true);
  });

  it("preserves check order exactly as provided", () => {
    const report = buildDoctorReport(OUTCOMES_ALL_OK);
    expect(report.checks.map((c) => c.name)).toEqual(["Version", "Node.js", "FFmpeg"]);
  });

  it("omits hint when not provided (doesn't emit hint:undefined)", () => {
    const report = buildDoctorReport([{ name: "X", ok: true, detail: "fine" }]);
    expect(report.checks[0]).toEqual({ name: "X", ok: true, detail: "fine" });
    expect("hint" in report.checks[0]!).toBe(false);
  });

  it("preserves hint when provided", () => {
    const report = buildDoctorReport(OUTCOMES_WITH_FAILURE);
    const docker = report.checks.find((c) => c.name === "Docker");
    expect(docker?.hint).toBe("https://docs.docker.com/get-docker/");
  });

  describe("redact option", () => {
    const originalHome = process.env["HOME"];
    beforeEach(() => {
      process.env["HOME"] = "/Users/alice";
    });
    afterEach(() => {
      if (originalHome !== undefined) process.env["HOME"] = originalHome;
      else delete process.env["HOME"];
    });

    it("redacts HOME in detail and hint when redact=true", () => {
      const outcomes: CheckOutcome[] = [
        {
          name: "Chrome",
          ok: false,
          detail: "system: /Users/alice/Applications/Chrome",
          hint: "Try /Users/alice/bin/chrome",
        },
      ];
      const report = buildDoctorReport(outcomes, { redact: true });
      expect(report.checks[0]?.detail).toBe("system: $HOME/Applications/Chrome");
      expect(report.checks[0]?.hint).toBe("Try $HOME/bin/chrome");
    });

    it("leaves HOME alone when redact is off (default)", () => {
      const outcomes: CheckOutcome[] = [
        { name: "Chrome", ok: true, detail: "/Users/alice/Chrome" },
      ];
      expect(buildDoctorReport(outcomes).checks[0]?.detail).toBe("/Users/alice/Chrome");
    });
  });
});

describe("checkFramesCache", () => {
  it("reports the Windows cache without creating a work folder", () => {
    const home = mkdtempSync(join(tmpdir(), "hf-doctor-profile-"));
    const local = join(home, "Local");
    const temp = join(local, "Temp");
    mkdirSync(temp, { recursive: true });
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      for (const key of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(key, temp);
      vi.stubEnv("LOCALAPPDATA", local);
      vi.stubEnv("HYPERFRAMES_CACHE_DIR", join(home, ".cache", "hyperframes"));
      vi.stubEnv("HOME", home);
      vi.stubEnv("USERPROFILE", home);
      const result = checkFramesCache({}, () => 50_000);
      expect(result.detail).toContain(join(home, ".cache", "hyperframes", "work"));
      expect(existsSync(join(home, ".cache"))).toBe(false);
    } finally {
      platform.mockRestore();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reports disabled state with the raw env value when the user opts out", () => {
    const result = checkFramesCache(
      { HYPERFRAMES_EXTRACT_CACHE_DIR: "off" },
      () => 100_000,
      () => true,
    );
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("Disabled (off)");
    expect(result.detail).toContain("per-render workDir");
  });

  it("reports the effective directory + free space + default source when env is unset", () => {
    const result = checkFramesCache(
      {},
      () => 50_000, // ~48.8 GB
      () => true,
    );
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("48.8 GB free");
    expect(result.detail).toContain("default");
  });

  it("reports a positive env override with source: HYPERFRAMES_EXTRACT_CACHE_DIR", () => {
    const result = checkFramesCache(
      { HYPERFRAMES_EXTRACT_CACHE_DIR: "/mnt/scratch/hf" },
      () => 10_000,
      () => true,
    );
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("/mnt/scratch/hf");
    expect(result.detail).toContain("HYPERFRAMES_EXTRACT_CACHE_DIR");
  });

  it("fails with a relocation hint when free space at the cache location is <2 GB", () => {
    const result = checkFramesCache(
      { HYPERFRAMES_EXTRACT_CACHE_DIR: "/tmp/hf" },
      () => 512, // 0.5 GB
      () => true,
    );
    expect(result.ok).toBe(false);
    expect(result.hint).toContain("--frames-cache-dir");
    expect(result.hint).toContain("HYPERFRAMES_EXTRACT_CACHE_DIR");
  });

  it("falls back to the first existing ancestor when the cache dir does not exist yet", () => {
    const seen: string[] = [];
    const result = checkFramesCache(
      { HYPERFRAMES_EXTRACT_CACHE_DIR: "/mnt/scratch/newly/created/subdir" },
      (path) => {
        seen.push(path);
        return 20_000;
      },
      (path) => path === "/mnt/scratch",
    );
    expect(result.ok).toBe(true);
    // statfs was called against the walked-up ancestor, not the raw dir.
    expect(seen).toContain("/mnt/scratch");
  });

  it("handles a null free-space reading without failing the check", () => {
    const result = checkFramesCache(
      { HYPERFRAMES_EXTRACT_CACHE_DIR: "/mnt/scratch" },
      () => null,
      () => true,
    );
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("free space unknown");
  });
});

describe("checkOptionalPackage", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("reports a package that has not been installed yet as ok, installing on first use", () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "hf-doctor-optional-"));
    dirs.push(cacheDir);
    const cliUrl = pathToFileURL(join(cacheDir, "cli.js")).href;
    expect(checkOptionalPackage("onnxruntime-node", cacheDir, cliUrl)).toEqual({
      ok: true,
      detail: "Not installed (installs on first use)",
    });
  });

  function checkCachedManifest(manifest: string) {
    const cacheDir = mkdtempSync(join(tmpdir(), "hf-doctor-optional-"));
    dirs.push(cacheDir);
    const pkgDir = join(
      optionalPackageDir("@google/genai", cacheDir),
      "node_modules/@google/genai",
    );
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, "package.json"), manifest);
    const cliUrl = pathToFileURL(join(cacheDir, "cli.js")).href;
    return checkOptionalPackage("@google/genai", cacheDir, cliUrl);
  }

  it("reports the installed version read from the cached package", () => {
    expect(checkCachedManifest('{"version":"1.52.0"}')).toEqual({
      ok: true,
      detail: "1.52.0 installed",
    });
  });

  it.each(['{"version":', "null", '{"version":123}'])(
    "finishes the dependency check with an invalid cached manifest: %s",
    (manifest) => {
      expect(checkCachedManifest(manifest)).toEqual({
        ok: true,
        detail: "Not installed (installs on first use)",
      });
    },
  );
});

describe("checkSettingsLock", () => {
  it("names a lock left by a process that stopped, and leaves it for the person to remove", async () => {
    const { checkSettingsLock } = await import("./doctor.js");
    const dir = mkdtempSync(join(tmpdir(), "hf-doctor-lock-"));
    try {
      const lock = join(dir, "config.json.lock");
      expect(checkSettingsLock(lock)).toEqual({ ok: true, detail: "Not locked" });

      writeFileSync(lock, "stopped");
      const past = new Date(Date.now() - 60_000);
      utimesSync(lock, past, past);
      const result = checkSettingsLock(lock);

      expect(result.ok).toBe(false);
      expect(result.hint).toContain(`delete ${lock}`);
      expect(existsSync(lock)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ffmpegDoctorDetail", () => {
  it("marks the tested build and warns on any other", () => {
    expect(ffmpegDoctorDetail(`ffmpeg n${TESTED_FFMPEG_VERSION}-66-gabc`)).toContain(
      "(tested build)",
    );
    for (const other of [
      "ffmpeg 7.0.2-static",
      `ffmpeg 7.1 at ~/ffmpeg-${TESTED_FFMPEG_VERSION}/bin/ffmpeg`,
      `ffmpeg ${TESTED_FFMPEG_VERSION}0-static`,
    ]) {
      expect(ffmpegDoctorDetail(other)).toContain(`only comparable on ${TESTED_FFMPEG_VERSION}`);
    }
  });

  it("names the build CI and the render images pin", () => {
    const root = join(__dirname, "../../../..");
    for (const f of [
      ".github/actions/install-ffmpeg-linux/action.yml",
      "packages/cli/src/docker/Dockerfile.render",
      "packages/gcp-cloud-run/Dockerfile",
      "Dockerfile.test",
      "examples/k8s-jobs/Dockerfile.example",
    ]) {
      expect(readFileSync(join(root, f), "utf8")).toContain(`n${TESTED_FFMPEG_VERSION}-`);
    }
  });
});

describe("checkWhisper", () => {
  const dirs: string[] = [];

  function stubPathWith(...tools: string[]): void {
    const bin = mkdtempSync(join(tmpdir(), "hf-doctor-whisper-path-"));
    dirs.push(bin);
    for (const tool of tools) {
      const file = join(bin, process.platform === "win32" ? `${tool}.exe` : tool);
      writeFileSync(file, "", { mode: 0o755 });
    }
    vi.stubEnv("PATH", bin);
  }

  afterEach(() => {
    vi.doUnmock("node:os");
    vi.unstubAllEnvs();
    vi.resetModules();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("reports ok without a dead-end hint on Linux when auto-build tools are present", async () => {
    const cache = mkdtempSync(join(tmpdir(), "hf-doctor-whisper-cache-"));
    dirs.push(cache);
    vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
    vi.stubEnv("HYPERFRAMES_WHISPER_PATH", "");
    stubPathWith("git", "cmake", "cc", "c++", "make");
    vi.resetModules();
    vi.doMock("node:os", async (original) => ({
      ...(await original<typeof import("node:os")>()),
      platform: () => "linux",
    }));

    const { checkWhisper } = await import("./doctor.js");
    const result = await checkWhisper();
    expect(result).toEqual({
      ok: true,
      detail: "Not installed yet (auto-builds whisper.cpp on first transcription)",
    });
  });

  it("reports ok with the binary path when HYPERFRAMES_WHISPER_PATH is set", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-doctor-whisper-env-"));
    dirs.push(dir);
    const binary = join(dir, "whisper-cli");
    writeFileSync(binary, "binary", { mode: 0o755 });
    vi.stubEnv("HYPERFRAMES_WHISPER_PATH", binary);
    stubPathWith();
    vi.resetModules();
    vi.doMock("node:os", async (original) => ({
      ...(await original<typeof import("node:os")>()),
      platform: () => "linux",
    }));

    const { checkWhisper } = await import("./doctor.js");
    expect(await checkWhisper()).toEqual({ ok: true, detail: binary });
  });

  it("warns on Linux when gcc is present without g++ or make", async () => {
    const cache = mkdtempSync(join(tmpdir(), "hf-doctor-whisper-cache-"));
    dirs.push(cache);
    vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
    vi.stubEnv("HYPERFRAMES_WHISPER_PATH", "");
    vi.resetModules();
    vi.doMock("node:os", async (original) => ({
      ...(await original<typeof import("node:os")>()),
      platform: () => "linux",
    }));

    const { checkWhisper } = await import("./doctor.js");
    stubPathWith("git", "cmake", "gcc", "make");
    const noCxx = await checkWhisper();
    expect(noCxx.ok).toBe(false);
    expect(noCxx.hint).toContain("sudo apt-get install -y git cmake build-essential");

    stubPathWith("git", "cmake", "gcc", "g++");
    const noMake = await checkWhisper();
    expect(noMake.ok).toBe(false);
    expect(noMake.hint).toContain("sudo apt-get install -y git cmake build-essential");
  });

  it("reports ok on macOS when Homebrew is available to install whisper-cpp", async () => {
    const cache = mkdtempSync(join(tmpdir(), "hf-doctor-whisper-cache-"));
    dirs.push(cache);
    vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
    vi.stubEnv("HYPERFRAMES_WHISPER_PATH", "");
    stubPathWith("brew");
    vi.resetModules();
    vi.doMock("node:os", async (original) => ({
      ...(await original<typeof import("node:os")>()),
      platform: () => "darwin",
    }));
    vi.doMock("node:fs", async (original) => {
      const fs = await original<typeof import("node:fs")>();
      return {
        ...fs,
        existsSync: (path: string) =>
          ["/opt/homebrew/bin/whisper-cli", "/usr/local/bin/whisper-cli"].includes(path)
            ? false
            : fs.existsSync(path),
      };
    });
    try {
      const { checkWhisper } = await import("./doctor.js");
      const result = await checkWhisper();
      expect(result).toEqual({
        ok: true,
        detail: "Not installed yet (installs via Homebrew on first transcription)",
      });
    } finally {
      vi.doUnmock("node:fs");
    }
  });

  it("warns with Linux apt and auto-build instructions when prerequisites are missing", async () => {
    const cache = mkdtempSync(join(tmpdir(), "hf-doctor-whisper-cache-"));
    dirs.push(cache);
    vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
    vi.stubEnv("HYPERFRAMES_WHISPER_PATH", "");
    stubPathWith("git");
    vi.resetModules();
    vi.doMock("node:os", async (original) => ({
      ...(await original<typeof import("node:os")>()),
      platform: () => "linux",
    }));

    const { checkWhisper } = await import("./doctor.js");
    const result = await checkWhisper();
    expect(result.ok).toBe(false);
    expect(result.hint).toContain("sudo apt install whisper.cpp");
    expect(result.hint).toContain("HYPERFRAMES_WHISPER_PATH");
    expect(result.hint).toContain("hyperframes transcribe");
    expect(result.hint).not.toMatch(/then re-run\b/);
  });
});
