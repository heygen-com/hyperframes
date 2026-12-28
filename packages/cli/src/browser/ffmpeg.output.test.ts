import { afterEach, expect, it, vi } from "vitest";

const skipped = vi.hoisted(() => ({
  path: undefined as string | undefined,
  note: undefined as string | undefined,
}));
vi.mock("@hyperframes/parsers/ff-binaries", () => ({
  FFMPEG_PATH_ENV: "HYPERFRAMES_FFMPEG_PATH",
  FFPROBE_PATH_ENV: "HYPERFRAMES_FFPROBE_PATH",
  findFfBinary: () => undefined,
  getSkippedX86Binary: () => skipped.path,
  skippedFfBinaryNote: (name: string) => (name === "ffmpeg" ? skipped.note : undefined),
}));
vi.mock("@hyperframes/engine", () => ({ getCachedGpuEncoder: vi.fn() }));

const { getFFmpegInstallHint } = await import("./ffmpeg.js");

afterEach(() => {
  skipped.path = undefined;
  skipped.note = undefined;
  vi.restoreAllMocks();
});

it("says an x86_64-only ffmpeg was ignored without naming its path, which can reach Studio's JSON", () => {
  skipped.path = "/Users/someone/tools\u0007/ffmpeg";

  const hint = getFFmpegInstallHint();

  expect(hint).toContain("(ignored an x86_64-only ffmpeg: it cannot run on this Mac)");
  expect(hint).not.toContain("/Users/someone");
});

it("adds why it passed over an ffmpeg in the project", () => {
  skipped.note =
    "An ffmpeg inside the project was not used: HyperFrames never runs a program from there by name.";

  expect(getFFmpegInstallHint()).toContain(` ${skipped.note}`);
});

it("on Windows, names both variables and the install command when nothing is found", () => {
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  try {
    const hint = getFFmpegInstallHint();
    expect(hint).toContain("winget install --id Gyan.FFmpeg -e");
    expect(hint).toContain("HYPERFRAMES_FFMPEG_PATH and HYPERFRAMES_FFPROBE_PATH");
  } finally {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
  }
});
