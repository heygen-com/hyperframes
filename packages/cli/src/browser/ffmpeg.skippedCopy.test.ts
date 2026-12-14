import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const platform = process.platform;
const ESC = String.fromCharCode(27);

afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

it("after the CLI drops untrusted PATH folders, says why the project's ffmpeg.exe was skipped, with its path only in doctor's text", async () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "hf-ff-cli-project-")));
  const bundled = join(project, "node_modules", "ffmpeg-static");
  const skipped = join(bundled, "ffmpeg.exe");
  mkdirSync(bundled, { recursive: true });
  writeFileSync(skipped, "");
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  vi.spyOn(process, "cwd").mockReturnValue(project);
  vi.stubEnv("PATH", bundled);
  vi.stubEnv("HYPERFRAMES_FFMPEG_PATH", "");
  vi.stubEnv("HYPERFRAMES_FFPROBE_PATH", "");
  vi.stubEnv("NoDefaultCurrentDirectoryInExePath", undefined);
  vi.resetModules();

  try {
    await import("../utils/windowsExeSearch.js");
    const { findFFmpeg, getFFmpegInstallHint } = await import("./ffmpeg.js");
    const { buildDoctorReport, printDoctorOutcomes } = await import("../commands/doctor.js");

    expect(process.env.PATH?.split(win32.delimiter)).not.toContain(bundled);
    expect(findFFmpeg()).toBeUndefined();
    const hint = getFFmpegInstallHint();
    expect(hint).toContain(
      "An ffmpeg inside the project was not used: HyperFrames never runs a program from there by name. To use it, set HYPERFRAMES_FFMPEG_PATH to its full path.",
    );
    expect(hint).not.toContain(project);

    const outcome = { name: "FFmpeg", ok: false, detail: "FFmpeg is required.", hint };
    expect(JSON.stringify(buildDoctorReport([outcome], { redact: true }))).not.toContain(project);
    const said: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      said.push(args.join(" "));
    });
    printDoctorOutcomes([outcome]);
    const text = said.join("\n").replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), "");
    expect(text).toContain(`Skipped (not a trusted folder): "${skipped}"`);
    expect(said.filter((line) => line.includes("Skipped ("))).toHaveLength(1);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
