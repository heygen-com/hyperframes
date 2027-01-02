import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";

const { probe } = vi.hoisted(() => ({
  probe: vi.fn(async () => ({ stdout: "2.5\n", stderr: "" })),
}));
vi.mock("node:child_process", () => {
  const execFile = Object.assign(vi.fn(), { [promisify.custom]: probe });
  const mocked = { execFile, spawn: vi.fn() };
  return { ...mocked, default: mocked };
});
vi.mock("../browser/ffmpeg.js", () => ({
  findFFmpeg: () => "ffmpeg",
  findFFprobe: () => "ffprobe",
  getFFmpegInstallHint: () => "install ffmpeg",
}));

import { limitFor } from "./offload.js";

describe("offload child-process options", () => {
  it("hides the ffprobe console window", async () => {
    await limitFor("clip.mp4", "video", undefined, 1024 * 1024);

    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe.mock.calls[0]).toEqual([
      "ffprobe",
      expect.arrayContaining(["clip.mp4"]),
      expect.objectContaining({ windowsHide: true }),
    ]);
  });
});
