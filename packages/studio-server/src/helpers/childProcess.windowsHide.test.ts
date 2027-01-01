import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const { execFileMock, spawnMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
  spawnMock: vi.fn(),
}));

vi.mock("node:child_process", () => {
  const mocked = { execFile: execFileMock, spawn: spawnMock };
  return { ...mocked, default: mocked };
});
vi.mock("@hyperframes/parsers/ff-binaries", () => ({
  findFfBinary: (name: string) => `/fake/bin/${name}`,
  requireFfBinary: (name: string) => `/fake/bin/${name}`,
}));

import { createMediaCodecProbeCache, probeAssetCodec } from "./mediaCodecMap.js";
import { probeMediaMetadata } from "./mediaMetadata.js";
import { decodeAudioPeaks } from "./waveform.js";

describe("Studio child-process options", () => {
  it("hides the ffprobe console window", async () => {
    execFileMock.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (...args: unknown[]) => void,
      ) => {
        callback(
          null,
          JSON.stringify({ streams: [{ codec_type: "video", codec_name: "h264" }] }),
          "",
        );
      },
    );

    await probeMediaMetadata("/tmp/clip.mp4");

    expect(execFileMock.mock.calls[0]?.[2]).toEqual(expect.objectContaining({ windowsHide: true }));
  });

  it.each([
    ["a timeout", { killed: true, signal: "SIGTERM", code: null }, 1],
    ["a stopped process with an exit code", { killed: true, code: 1 }, 1],
    ["a quick failure", { killed: false, code: 1 }, 2],
    ["a quick spawn failure", { killed: false, code: "EAGAIN" }, 2],
    ["a process stopped by a signal", { killed: false, signal: "SIGKILL", code: null }, 1],
  ] as const)("limits ffprobe attempts after %s", async (_reason, failure, attempts) => {
    const dir = mkdtempSync(join(tmpdir(), "probe-timeout-"));
    const clip = join(dir, "clip.mp4");
    const cache = createMediaCodecProbeCache();
    execFileMock.mockReset().mockImplementation((_command, _args, _options, callback) => {
      callback(failure, "", "");
    });
    try {
      writeFileSync(clip, "video");
      await expect(probeAssetCodec(clip, undefined, cache)).resolves.toBeNull();
      await expect(probeAssetCodec(clip, undefined, cache)).resolves.toBeNull();
      expect(execFileMock).toHaveBeenCalledTimes(attempts);
    } finally {
      execFileMock.mockReset();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hides the waveform FFmpeg console window", async () => {
    const proc = new EventEmitter() as EventEmitter & { stdout: EventEmitter };
    proc.stdout = new EventEmitter();
    spawnMock.mockImplementation(() => {
      queueMicrotask(() => {
        proc.stdout.emit("data", Buffer.from(new Float32Array([0.5]).buffer));
        proc.emit("close", 0);
      });
      return proc;
    });
    execFileMock.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (...args: unknown[]) => void,
      ) =>
        callback(
          null,
          JSON.stringify({ streams: [{ codec_type: "audio", codec_name: "aac" }] }),
          "",
        ),
    );

    await decodeAudioPeaks("/tmp/audio.wav");

    expect(spawnMock.mock.calls[0]?.[2]).toEqual(expect.objectContaining({ windowsHide: true }));
  });
});
