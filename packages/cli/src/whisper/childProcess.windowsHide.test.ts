import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  execFile: vi.fn(),
  spawn: vi.fn(),
}));
vi.mock("node:child_process", () => ({ ...native, default: native }));
vi.mock("./manager.js", () => ({
  DEFAULT_MODEL: "small.en",
  ensureWhisper: async () => ({ executablePath: "whisper-cli", source: "env" }),
  ensureModel: async (model: string) => join(dir, `ggml-${model}.bin`),
  hasFFmpeg: () => true,
  pinnedWhisperModel: (model: string) => ({ name: `ggml-${model}.bin`, bytes: 0, sha256: "" }),
}));
vi.mock("../browser/ffmpeg.js", () => ({
  findFFprobe: () => "ffprobe",
  findFFmpeg: () => "ffmpeg",
  getFFmpegInstallHint: () => "ffmpeg",
}));

import { findParakeet, SHERPA_RESULT_PREFIX } from "./parakeet.js";
import { transcribeWithSherpa } from "./sherpa.js";
import { transcribe } from "./transcribe.js";
import { encodeWav } from "./wav.test-helpers.js";

/** An execFile stand-in: answers `stdout` once the caller has its child's streams. */
function answering(stdout: (args: string[]) => string) {
  return (_file: string, args: string[], _options: unknown, done: (...a: unknown[]) => void) => {
    const child = { stdout: new PassThrough(), stderr: new PassThrough() };
    setImmediate(() => {
      const said = stdout(args);
      child.stdout.end(said);
      child.stderr.end();
      done(null, said, "");
    });
    return child;
  };
}

const optionsOf = (mock: { mock: { calls: unknown[][] } }) => mock.mock.calls.map((c) => c[2]);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hf-whisper-hide-"));
  for (const mock of Object.values(native)) mock.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** A prepared WAV that ffprobe reports as one, and a whisper-cli that prints its version. */
function preparedAudio(): string {
  writeFileSync(join(dir, "audio.wav"), encodeWav([0, 0], 16_000));
  native.execFileSync.mockImplementation((file: string) =>
    file === "ffprobe"
      ? JSON.stringify({
          streams: [
            { codec_type: "audio", codec_name: "pcm_s16le", sample_rate: "16000", channels: 1 },
          ],
        })
      : "whisper.cpp version: 1.9.5\n",
  );
  return join(dir, "audio.wav");
}

function expectEveryChildHidden(): void {
  for (const options of [...optionsOf(native.execFileSync), ...optionsOf(native.execFile)]) {
    expect(options).toEqual(expect.objectContaining({ windowsHide: true }));
  }
}

describe("transcription child-process options", () => {
  it("hides the ffprobe and whisper console windows", async () => {
    const audio = preparedAudio();
    native.execFile.mockImplementation(
      answering((args) => {
        const output = args[args.indexOf("--output-file") + 1];
        writeFileSync(`${output}.json`, JSON.stringify({ result: {}, transcription: [] }));
        return "";
      }),
    );

    await transcribe(audio, dir);

    expect(native.execFileSync.mock.calls.map((c) => c[0])).toContain("ffprobe");
    expect(native.execFile.mock.calls.map((c) => c[0])).toEqual(["whisper-cli"]);
    expectEveryChildHidden();
  });

  it("hides the whisper version check a failed decode runs", async () => {
    const audio = preparedAudio();
    native.execFile.mockImplementation(
      (_file: string, _args: string[], _options: unknown, done: (...a: unknown[]) => void) => {
        const child = { stdout: new PassThrough(), stderr: new PassThrough() };
        setImmediate(() => {
          child.stdout.end();
          child.stderr.end();
          done(new Error("decoder failed"), "", "");
        });
        return child;
      },
    );

    await expect(transcribe(audio, dir)).rejects.toThrow();

    const version = native.execFileSync.mock.calls.find((c) => c[0] === "whisper-cli");
    expect(version?.[1]).toEqual(["--version"]);
    expectEveryChildHidden();
  });

  it("hides the Parakeet runtime check and decoder", async () => {
    const bundle = join(dir, "bundle");
    const runtime = join(bundle, "node_modules", "sherpa-onnx-node");
    mkdirSync(runtime, { recursive: true });
    writeFileSync(
      join(runtime, "package.json"),
      JSON.stringify({ name: "sherpa-onnx-node", main: "index.js", version: "1.13.8" }),
    );
    writeFileSync(join(runtime, "index.js"), "module.exports = {};");
    writeFileSync(join(dir, "speech.wav"), encodeWav([0, 0], 16_000));
    native.spawn.mockImplementation(() => {
      const probe = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stderr: new PassThrough(),
        killed: false,
      });
      setImmediate(() => probe.emit("close", 0, null));
      return probe;
    });
    native.execFile.mockImplementation(answering(() => `${SHERPA_RESULT_PREFIX}[]\n`));

    await transcribeWithSherpa(join(dir, "speech.wav"), dir, {
      signal: new AbortController().signal,
      runtimeDir: join(dir, "cache"),
      cliUrl: pathToFileURL(join(bundle, "dist", "cli.js")).href,
    });

    expect(native.spawn).toHaveBeenCalledTimes(1);
    expect(native.execFile).toHaveBeenCalledTimes(1);
    for (const options of [...optionsOf(native.spawn), ...optionsOf(native.execFile)]) {
      expect(options).toEqual(expect.objectContaining({ windowsHide: true }));
    }
  });

  it("hides the parakeet-mlx runnability check", () => {
    const runner = join(dir, "parakeet-mlx");
    writeFileSync(runner, "");
    vi.stubEnv("HYPERFRAMES_PARAKEET", runner);
    native.execFileSync.mockReturnValue("");

    expect(findParakeet()).toBe(runner);
    expect(native.execFileSync.mock.calls[0]?.[2]).toEqual(
      expect.objectContaining({ windowsHide: true }),
    );
  });
});
