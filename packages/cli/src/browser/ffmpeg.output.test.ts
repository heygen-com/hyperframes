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

// fails without the fix: the path of the binary that was passed over was printed as found
it("shows control characters in an ignored binary's path as text", () => {
  skipped.path = "/opt/tools\u0007/ffmpeg";

  const hint = getFFmpegInstallHint();

  expect(hint).toContain("(ignored /opt/tools\\x07/ffmpeg: x86_64 only");
  expect(hint).not.toContain("\u0007");
});

it("says which ffmpeg it passed over in the project, and how to use it anyway", () => {
  skipped.note =
    "C:\\proj\\node_modules\\ffmpeg-static\\ffmpeg.exe was not used: a program inside the project or a node_modules folder is never run by name. To use it, set HYPERFRAMES_FFMPEG_PATH to its full path.";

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
