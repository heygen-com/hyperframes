import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ensureWhisper, findWhisper, WhisperUnavailableError } from "./manager.js";
const calls = vi.hoisted(() => ({ exec: vi.fn() }));
vi.mock("node:child_process", () => ({ execFileSync: calls.exec }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    existsSync: (path: string) =>
      ["/opt/homebrew/bin/whisper-cli", "/usr/local/bin/whisper-cli"].includes(path)
        ? false
        : fs.existsSync(path),
  };
});
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  platform: () => "darwin",
}));
const isTool = (command: string, name: string) =>
  new RegExp(`(^|[\\\\/])${name}(\\.exe)?$`, "i").test(command);
const temps: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  calls.exec.mockReset();
  vi.doMock("node:os", async (original) => ({
    ...(await original<typeof import("node:os")>()),
    platform: () => "darwin",
  }));
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// The lookup walks PATH in-process, so PATH holds only the tools a test wants found.
function pathWith(...tools: string[]): string {
  const bin = mkdtempSync(join(tmpdir(), "hf-whisper-path-"));
  temps.push(bin);
  for (const tool of tools) {
    const file = join(bin, process.platform === "win32" ? `${tool}.exe` : tool);
    writeFileSync(file, "", { mode: 0o755 });
  }
  vi.stubEnv("PATH", bin);
  return bin;
}
it("never installs when the runtime vanishes after discovery and installation is disabled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-missing-runtime-"));
  const binary = join(dir, "whisper-cli");
  writeFileSync(binary, "runtime");
  vi.stubEnv("HYPERFRAMES_WHISPER_PATH", binary);
  pathWith("brew", "git", "cmake");
  calls.exec.mockImplementation(() => {
    throw new Error("not available");
  });
  try {
    expect(findWhisper()?.executablePath).toBe(binary);
    rmSync(binary);
    await expect(ensureWhisper({ installRuntime: false })).rejects.toBeInstanceOf(
      WhisperUnavailableError,
    );
    expect(
      calls.exec.mock.calls.filter(([command]) =>
        ["brew", "git", "cmake"].some((name) => isTool(command, name)),
      ),
    ).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("clones whisper.cpp inside its build dir, with no cache path on the command line", async () => {
  const cache = mkdtempSync(join(tmpdir(), "hf-whisper-cache-"));
  vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
  vi.resetModules();
  const { ensureWhisper: ensure, WhisperUnavailableError: Unavailable } =
    await import("./manager.js");
  pathWith("git", "cmake");
  calls.exec.mockImplementation((command: string, args: string[]) => {
    if (isTool(command, "git") && args[0] === "clone") throw new Error("stop after the clone");
    return "";
  });
  try {
    await expect(ensure()).rejects.toBeInstanceOf(Unavailable);
    const clone = calls.exec.mock.calls.find(([c, a]) => isTool(c, "git") && a[0] === "clone");
    const [, args, options] = clone as [string, string[], { cwd?: string }];
    expect(args.some((arg) => arg.includes(cache))).toBe(false);
    expect(options.cwd).toBe(join(cache, "whisper", "whisper.cpp"));
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")(
  "rejects a cached whisper binary with a writable sibling library",
  async () => {
    const cache = mkdtempSync(join(tmpdir(), "hf-whisper-library-"));
    temps.push(cache);
    vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
    vi.resetModules();
    const { findWhisper: find } = await import("./manager.js");
    pathWith();
    const bin = join(cache, "whisper", "whisper.cpp", "build", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "whisper-cli"), "binary");
    const library = join(bin, "libwhisper.so");
    writeFileSync(library, "library");
    chmodSync(library, 0o666);
    expect(find()).toBeUndefined();
  },
);

it("builds only the reviewed whisper.cpp commit", async () => {
  const cache = mkdtempSync(join(tmpdir(), "hf-whisper-cache-"));
  vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
  vi.resetModules();
  const { ensureWhisper: ensure } = await import("./manager.js");
  pathWith("git", "cmake");
  calls.exec.mockImplementation((command: string, args: string[]) => {
    if (isTool(command, "git") && args[0] === "rev-parse") return "0123456789abcdef\n";
    return "";
  });
  try {
    await expect(ensure()).rejects.toThrow();
    const clone = calls.exec.mock.calls.find(([c, a]) => isTool(c, "git") && a[0] === "clone");
    expect((clone as [string, string[]])[1]).toEqual(expect.arrayContaining(["--branch"]));
    expect(calls.exec.mock.calls.some(([command]) => isTool(command, "cmake"))).toBe(false);
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
});

it("runs the clone, the pin check and both cmake steps with none of the caller's git variables", async () => {
  const cache = mkdtempSync(join(tmpdir(), "hf-whisper-cache-"));
  vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
  vi.stubEnv("GIT_DIR", "/elsewhere/.git");
  vi.stubEnv("GIT_WORK_TREE", "/elsewhere");
  vi.stubEnv("GIT_CONFIG_COUNT", "1");
  vi.stubEnv("GIT_CONFIG_KEY_0", "core.fsmonitor");
  vi.stubEnv("GIT_CONFIG_VALUE_0", "/elsewhere/run-me");
  vi.stubEnv("GIT_EXEC_PATH", "/elsewhere/libexec");
  vi.resetModules();
  const { ensureWhisper: ensure } = await import("./manager.js");
  pathWith("git", "cmake");
  calls.exec.mockImplementation((command: string, args: string[]) =>
    isTool(command, "git") && args[0] === "rev-parse"
      ? "d1be6fde11ac6e0407606b4e42fe72d34add8037\n"
      : "",
  );
  try {
    await expect(ensure()).rejects.toThrow(/whisper-cli not found/);
    const build = calls.exec.mock.calls.filter(
      ([command, args]) =>
        (isTool(command, "git") && ["clone", "rev-parse"].includes(args[0])) ||
        isTool(command, "cmake"),
    );
    expect(
      build.map(([command, args]) => `${isTool(command, "git") ? "git" : "cmake"} ${args[0]}`),
    ).toEqual(["git clone", "git rev-parse", "cmake -B", "cmake --build"]);
    for (const [, , options] of build) {
      const gitNames = Object.keys((options as { env: NodeJS.ProcessEnv }).env).filter((name) =>
        /^GIT_/i.test(name),
      );
      expect(gitNames.sort()).toEqual(["GIT_CEILING_DIRECTORIES", "GIT_TERMINAL_PROMPT"]);
    }
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
});

it("runs git with its console hidden while fetching whisper.cpp", async () => {
  const cache = mkdtempSync(join(tmpdir(), "hf-whisper-cache-"));
  temps.push(cache);
  vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
  vi.resetModules();
  const { ensureWhisper: ensure } = await import("./manager.js");
  pathWith("git", "cmake");
  calls.exec.mockImplementation((command: string, args: string[]) =>
    isTool(command, "git") && args[0] === "rev-parse" ? "0123456789abcdef\n" : "",
  );
  await expect(ensure()).rejects.toThrow();
  const git = calls.exec.mock.calls.filter(([command]) => isTool(command, "git"));
  expect(git.map(([, args]) => args[0])).toEqual(["clone", "rev-parse"]);
  for (const [, , options] of git) {
    expect(options).toEqual(expect.objectContaining({ windowsHide: true }));
  }
});

it.skipIf(process.platform === "win32")(
  "installs with the brew the trusted lookup approved, by its path",
  async () => {
    const cache = mkdtempSync(join(tmpdir(), "hf-whisper-cache-"));
    vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
    vi.stubEnv("HYPERFRAMES_WHISPER_PATH", "");
    vi.resetModules();
    const { ensureWhisper: ensure } = await import("./manager.js");
    const bin = pathWith("brew");
    calls.exec.mockImplementation(() => {
      throw new Error("not available");
    });
    try {
      await expect(ensure()).rejects.toThrow();
      const runs = calls.exec.mock.calls.map(([command]) => command as string);
      expect(runs).toContain(join(bin, "brew"));
      expect(runs).not.toContain("brew");
    } finally {
      rmSync(cache, { recursive: true, force: true });
    }
  },
);

it("names the missing build tool when whisper.cpp cannot be built", async () => {
  vi.stubEnv("HYPERFRAMES_CACHE_DIR", mkdtempSync(join(tmpdir(), "hf-whisper-cache-")));
  pathWith("git");
  vi.resetModules();
  const { ensureWhisper: ensure } = await import("./manager.js");
  calls.exec.mockImplementation(() => "");
  await expect(ensure()).rejects.toThrow(/cannot build whisper\.cpp: cmake not found on PATH/);
});

it("names missing C/C++ compilers and make on Linux when any build prerequisite is absent", async () => {
  const cache = mkdtempSync(join(tmpdir(), "hf-whisper-cache-"));
  temps.push(cache);
  vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
  vi.stubEnv("HYPERFRAMES_WHISPER_PATH", "");
  vi.resetModules();
  vi.doMock("node:os", async (original) => ({
    ...(await original<typeof import("node:os")>()),
    platform: () => "linux",
  }));
  try {
    const { ensureWhisper: ensure } = await import("./manager.js");
    calls.exec.mockImplementation(() => "");

    pathWith("git", "cmake", "c++", "make");
    await expect(ensure()).rejects.toThrow(/cannot build whisper\.cpp: cc not found on PATH/);

    pathWith("git", "cmake", "gcc", "make");
    await expect(ensure()).rejects.toThrow(/cannot build whisper\.cpp: c\+\+ not found on PATH/);

    pathWith("git", "cmake", "gcc", "g++");
    await expect(ensure()).rejects.toThrow(/cannot build whisper\.cpp: make not found on PATH/);

    pathWith();
    await expect(ensure()).rejects.toThrow(
      /cannot build whisper\.cpp: git, cmake, cc, c\+\+ and make not found on PATH/,
    );
  } finally {
    vi.doUnmock("node:os");
  }
});

it("uses -G Ninja on Linux when ninja is available without make", async () => {
  const cache = mkdtempSync(join(tmpdir(), "hf-whisper-cache-"));
  temps.push(cache);
  vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
  vi.stubEnv("HYPERFRAMES_WHISPER_PATH", "");
  pathWith("git", "cmake", "clang", "clang++", "ninja");
  vi.resetModules();
  vi.doMock("node:os", async (original) => ({
    ...(await original<typeof import("node:os")>()),
    platform: () => "linux",
  }));
  try {
    const { ensureWhisper: ensure } = await import("./manager.js");
    calls.exec.mockImplementation((command: string, args: string[]) =>
      isTool(command, "git") && args[0] === "rev-parse"
        ? "d1be6fde11ac6e0407606b4e42fe72d34add8037\n"
        : "",
    );
    await expect(ensure()).rejects.toThrow(/whisper-cli not found/);
    const configure = calls.exec.mock.calls.find(
      ([command, args]) => isTool(command, "cmake") && args[0] === "-B",
    );
    expect((configure as [string, string[]])[1]).toEqual(["-B", "build", "-G", "Ninja"]);
  } finally {
    vi.doUnmock("node:os");
  }
});

it("names cc instead of a blank string when appleStubs blocks cc on macOS", async () => {
  const cache = mkdtempSync(join(tmpdir(), "hf-whisper-cache-"));
  temps.push(cache);
  vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
  vi.stubEnv("HYPERFRAMES_WHISPER_PATH", "");
  pathWith("git", "cmake");
  vi.resetModules();
  vi.doMock("node:os", async (original) => ({
    ...(await original<typeof import("node:os")>()),
    platform: () => "darwin",
  }));
  vi.doMock("../utils/appleStubs.js", () => ({
    runsWithoutInstallPrompt: (command: string) => command !== "cc",
  }));
  try {
    const { ensureWhisper: ensure } = await import("./manager.js");
    calls.exec.mockImplementation(() => "");
    await expect(ensure()).rejects.toThrow(/cannot build whisper\.cpp: cc not found on PATH/);
  } finally {
    vi.doUnmock("../utils/appleStubs.js");
    vi.doUnmock("node:os");
  }
});

it("gives a Linux user apt, auto-build, and HYPERFRAMES_WHISPER_PATH guidance without a dead-end re-run", async () => {
  vi.resetModules();
  vi.doMock("node:os", async (original) => ({
    ...(await original<typeof import("node:os")>()),
    platform: () => "linux",
  }));
  try {
    const { getInstallInstructions } = await import("./manager.js");
    const instructions = getInstallInstructions();
    expect(instructions).toContain("sudo apt install whisper.cpp");
    expect(instructions).toContain("sudo apt-get install -y git cmake build-essential");
    expect(instructions).toContain("HYPERFRAMES_WHISPER_PATH");
    expect(instructions).toContain("whisper-cli");
    expect(instructions).toContain("hyperframes transcribe");
    expect(instructions).not.toMatch(/then re-run\b/);
  } finally {
    vi.doUnmock("node:os");
  }
});

it("reports when whisper.cpp can auto-install on first transcription", async () => {
  const cache = mkdtempSync(join(tmpdir(), "hf-whisper-cache-"));
  temps.push(cache);
  vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
  vi.stubEnv("HYPERFRAMES_WHISPER_PATH", "");

  vi.resetModules();
  vi.doMock("node:os", async (original) => ({
    ...(await original<typeof import("node:os")>()),
    platform: () => "linux",
  }));
  try {
    const { whisperAutoInstallMethod } = await import("./manager.js");
    pathWith("git", "cmake", "cc", "c++", "make");
    expect(whisperAutoInstallMethod()).toBe("build");
    pathWith("git", "cmake", "gcc", "g++", "make");
    expect(whisperAutoInstallMethod()).toBe("build");
    pathWith("git", "cmake", "clang", "clang++", "ninja");
    expect(whisperAutoInstallMethod()).toBe("build");
    pathWith("git", "cmake", "gcc", "make");
    expect(whisperAutoInstallMethod()).toBeNull();
    pathWith("git", "cmake", "gcc", "g++");
    expect(whisperAutoInstallMethod()).toBeNull();
    pathWith("git", "cmake");
    expect(whisperAutoInstallMethod()).toBeNull();
  } finally {
    vi.doUnmock("node:os");
  }

  vi.resetModules();
  vi.doMock("node:os", async (original) => ({
    ...(await original<typeof import("node:os")>()),
    platform: () => "freebsd",
  }));
  try {
    const { whisperAutoInstallMethod } = await import("./manager.js");
    pathWith("git", "cmake");
    expect(whisperAutoInstallMethod()).toBeNull();
  } finally {
    vi.doUnmock("node:os");
  }

  vi.resetModules();
  vi.doMock("node:os", async (original) => ({
    ...(await original<typeof import("node:os")>()),
    platform: () => "win32",
  }));
  try {
    const { whisperAutoInstallMethod } = await import("./manager.js");
    pathWith("git", "cmake");
    expect(whisperAutoInstallMethod()).toBeNull();
  } finally {
    vi.doUnmock("node:os");
  }
});

it("gives a Windows user one runnable winget line, and finds a Release-built whisper-cli.exe", async () => {
  const cache = mkdtempSync(join(tmpdir(), "hf-whisper-cache-"));
  vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
  vi.resetModules();
  vi.doMock("node:os", async (original) => ({
    ...(await original<typeof import("node:os")>()),
    platform: () => "win32",
  }));
  try {
    const { getInstallInstructions, findWhisper } = await import("./manager.js");
    expect(getInstallInstructions()).toContain("winget install -e --id Kitware.CMake");
    pathWith();
    calls.exec.mockImplementation(() => {
      throw new Error("not available");
    });
    const exe = join(cache, "whisper", "whisper.cpp", "build", "bin", "Release", "whisper-cli.exe");
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, "binary");
    expect(findWhisper()?.executablePath).toBe(exe);
  } finally {
    vi.doUnmock("node:os");
    rmSync(cache, { recursive: true, force: true });
  }
});
