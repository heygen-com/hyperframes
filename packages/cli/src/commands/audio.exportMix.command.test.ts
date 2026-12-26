import { runCommand } from "citty";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addOwnProject } from "../utils/ownProjects.js";

const { exportAudioMix } = vi.hoisted(() => ({
  exportAudioMix: vi.fn<
    (
      projectDir: string,
      outputPath: string,
      options: {
        allowOutsideProjectAssets?: boolean;
        onProgress: (job: unknown, message: string) => void;
        signal: AbortSignal;
      },
    ) => Promise<void>
  >(),
}));

vi.mock("@hyperframes/producer", () => ({ exportAudioMix }));

import audioCommand from "./audio.js";

let root: string;
let projectDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hf-export-mix-"));
  vi.stubEnv("HYPERFRAMES_CONFIG_DIR", join(root, "config"));
  projectDir = join(root, "cloned");
  mkdirSync(projectDir);
  mkdirSync(join(root, "outside"));
  writeFileSync(join(root, "outside", "song.mp3"), "x");
  writeFileSync(join(projectDir, "index.html"), '<audio src="../outside/song.mp3"></audio>');
  exportAudioMix.mockReset();
  exportAudioMix.mockResolvedValue(undefined);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const exportMix = async () => {
  await runCommand(audioCommand, {
    rawArgs: ["--export-mix", join(root, "mix.m4a"), "--dir", projectDir],
  });
  return exportAudioMix.mock.calls.at(-1)?.[2].allowOutsideProjectAssets;
};

describe("audio --export-mix and files outside the project", () => {
  it("leaves them out of a project with no record that is not the person's own, and names them", async () => {
    expect(await exportMix()).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("../outside/song.mp3"));
  });

  it.each([[[]], [["--json"]]])(
    "says on stderr that a long mix goes on, with %j",
    async (flags) => {
      vi.useFakeTimers();
      const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      exportAudioMix.mockImplementation(async (_project, _output, { onProgress }) => {
        vi.advanceTimersByTime(31_000);
        onProgress({}, "Processing audio");
      });
      try {
        await runCommand(audioCommand, {
          rawArgs: ["--export-mix", join(root, "mix.m4a"), "--dir", projectDir, ...flags],
        });
      } finally {
        vi.useRealTimers();
      }
      expect(write.mock.calls.flat()).toEqual(["Mixing the sound...\n", "Processing audio\n"]);
    },
  );

  it.skipIf(process.platform === "win32")("goes on when its launcher has exited", async () => {
    const launcher = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    await once(launcher, "spawn");
    vi.stubEnv("HYPERFRAMES_RENDER_DETACHED", undefined);
    vi.stubEnv("HYPERFRAMES_RENDER_OWNER_PID", `${launcher.pid}`);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    exportAudioMix.mockImplementation(async (_project, _output, { signal }) => {
      launcher.kill();
      await once(launcher, "exit");
      vi.advanceTimersByTime(5_000);
      signal.throwIfAborted();
    });
    try {
      await expect(exportMix()).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
      launcher.kill();
    }
  });

  it("stops the mix at Ctrl-C", async () => {
    exportAudioMix.mockImplementation(async (_project, _output, { signal }) => {
      process.emit("SIGINT");
      signal.throwIfAborted();
    });
    await expect(exportMix()).rejects.toThrow();
    expect(exportAudioMix).toHaveBeenCalled();
  });

  it("takes them for the person's own project, as render does", async () => {
    addOwnProject(projectDir);
    expect(await exportMix()).toBe(true);
  });
});
