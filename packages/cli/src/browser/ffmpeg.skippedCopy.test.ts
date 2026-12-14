import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const platform = process.platform;

afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

it("names the project's ffmpeg.exe after the CLI has dropped untrusted folders from PATH", async () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "hf-ff-cli-project-")));
  const bundled = join(project, "node_modules", "ffmpeg-static");
  mkdirSync(bundled, { recursive: true });
  writeFileSync(join(bundled, "ffmpeg.exe"), "");
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  vi.spyOn(process, "cwd").mockReturnValue(project);
  vi.stubEnv("PATH", bundled);
  vi.stubEnv("HYPERFRAMES_FFMPEG_PATH", "");
  vi.stubEnv("HYPERFRAMES_FFPROBE_PATH", "");
  vi.stubEnv("NoDefaultCurrentDirectoryInExePath", undefined);
  vi.resetModules();

  try {
    await import("../utils/windowsExeSearch.js");
    const { getFFmpegInstallHint } = await import("./ffmpeg.js");

    expect(process.env.PATH?.split(win32.delimiter)).not.toContain(bundled);
    expect(getFFmpegInstallHint()).toContain(
      `${join(bundled, "ffmpeg.exe")} was not used: a program inside the project or a node_modules folder is never run by name. To use it, set HYPERFRAMES_FFMPEG_PATH to its full path.`,
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
