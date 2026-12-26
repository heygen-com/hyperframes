import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "citty";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CliRuntimeError, consumeCommandResult } from "../utils/commandResult.js";

const cachedRuntimePath =
  "/cache/optional/sherpa-onnx-node@1.13.8/node_modules/sherpa-onnx-node/index.js";
const sherpa = {
  SHERPA_RUNTIME_DIR: "/cache/optional/sherpa-onnx-node@1.13.8",
  PARAKEET_MODEL_DIR: "/cache/parakeet/parakeet-tdt-0.6b-v3-int8",
  sherpaUnsupportedReason: vi.fn(),
  installSherpaRuntime: vi.fn(),
  ensureParakeetModel: vi.fn(),
  sherpaParakeetInstalled: vi.fn(),
  DecodeCancelled: class extends Error {},
};
vi.mock("../whisper/sherpa.js", () => sherpa);
const manager = { listWhisperModels: vi.fn() };
vi.mock("../whisper/manager.js", () => manager);
const findParakeet = vi.hoisted(() => vi.fn());
vi.mock("../whisper/parakeet.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../whisper/parakeet.js")>()),
  findParakeet,
}));

// The models other commands download on first use, cached under a temp folder the tests fill.
const cache = vi.hoisted(() => ({ dir: "" }));
const cached = (name: string, bytes: number) => ({ path: join(cache.dir, name), bytes });
vi.mock("../tts/manager.js", () => ({
  DEFAULT_MODEL: "kokoro-v1.0",
  ttsModelFiles: () => [cached("tts/kokoro-v1.0.onnx", 4), cached("tts/voices-v1.0.bin", 2)],
}));
vi.mock("../background-removal/manager.js", () => ({
  DEFAULT_MODEL: "u2net_human_seg",
  modelFiles: () => [cached("cutout/u2net_human_seg.onnx", 3)],
}));
vi.mock("../registry/localModel.js", () => ({
  LOCAL_MODEL_ID: "bge-small-en-v1.5",
  LOCAL_MODEL_ARTIFACTS: [{ dest: () => join(cache.dir, "bge", "model.onnx"), bytes: 1 }],
}));
vi.mock("../measure/hands.js", () => ({
  handModelFiles: () => [cached("mediapipe/hand_landmarker.task", 1)],
}));
vi.mock("../measure/opencv.js", () => ({
  openCvFiles: () => [cached("opencv/opencv.js", 1)],
}));

afterEach(() => {
  if (cache.dir) rmSync(cache.dir, { recursive: true, force: true });
  cache.dir = "";
});

/** Write `name` under the test cache with `bytes` bytes. */
function put(name: string, bytes: number): void {
  const path = join(cache.dir, name);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "x".repeat(bytes));
}

// The command's Ctrl-C scope, driven by the test instead of a real signal.
let cancel = new AbortController();
const dispose = vi.fn();
vi.mock("../utils/renderCancellation.js", () => ({
  createRenderCancellationScope: () => ({ signal: cancel.signal, dispose, checkAncestors() {} }),
}));

import modelsCmd from "./models.js";

async function install() {
  let exitCode = 0;
  let threw = false;
  try {
    await modelsCmd.run!({ args: { action: "install", name: "parakeet", json: true } } as never);
  } catch (err) {
    if (!(err instanceof CliRuntimeError)) throw err;
    exitCode = err.result.exitCode;
    threw = true;
  }
  exitCode ||= consumeCommandResult().exitCode;
  const out: Record<string, unknown> = JSON.parse(
    String(vi.mocked(console.log).mock.calls.at(-1)?.[0]),
  );
  return { exitCode, threw, out };
}

describe("models install parakeet --json", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cancel = new AbortController();
    consumeCommandResult();
    vi.spyOn(console, "log").mockImplementation(() => {});
    sherpa.sherpaUnsupportedReason.mockReturnValue(null);
    sherpa.installSherpaRuntime.mockResolvedValue({
      installed: true,
      runtimePath: cachedRuntimePath,
    });
    sherpa.ensureParakeetModel.mockResolvedValue(false);
  });
  afterEach(() => vi.restoreAllMocks());

  it("says on stderr what it is doing, and nothing else on stdout", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await install();
    expect(String(write.mock.calls[0]?.[0])).toContain("Checking the sherpa-onnx runtime");
    expect(console.log).toHaveBeenCalledTimes(1);
  });

  it("prints one result naming what it installed and where", async () => {
    expect(await install()).toEqual({
      exitCode: 0,
      threw: false,
      out: {
        ok: true,
        model: "parakeet-tdt-0.6b-v3",
        changed: true,
        runtimeDir: sherpa.SHERPA_RUNTIME_DIR,
        runtimePath: cachedRuntimePath,
        modelDir: sherpa.PARAKEET_MODEL_DIR,
      },
    });
    expect(dispose).toHaveBeenCalled();
  });

  it("reports changed: false when the runtime loads and the model verifies", async () => {
    sherpa.installSherpaRuntime.mockResolvedValue({
      installed: false,
      runtimePath: cachedRuntimePath,
    });
    expect((await install()).out).toMatchObject({ ok: true, changed: false });
  });

  it("reports a selected beside copy while retaining the cache destination", async () => {
    const runtimePath = "/bundle/node_modules/sherpa-onnx-node/index.js";
    sherpa.installSherpaRuntime.mockResolvedValue({ installed: false, runtimePath });
    expect((await install()).out).toMatchObject({
      ok: true,
      changed: false,
      runtimeDir: sherpa.SHERPA_RUNTIME_DIR,
      runtimePath,
    });
  });

  it("reports a failed install as ok:false with exit 1", async () => {
    sherpa.ensureParakeetModel.mockRejectedValue(new Error("tokens.txt did not match"));
    expect(await install()).toEqual({
      exitCode: 1,
      threw: true,
      out: { ok: false, error: expect.objectContaining({ message: "tokens.txt did not match" }) },
    });
  });

  it("refuses an unsupported system before downloading anything", async () => {
    sherpa.sherpaUnsupportedReason.mockReturnValue("Parakeet needs glibc 2.32 or newer");
    expect(await install()).toEqual({
      exitCode: 1,
      threw: true,
      out: {
        ok: false,
        error: expect.objectContaining({ message: "Parakeet needs glibc 2.32 or newer" }),
      },
    });
    expect(sherpa.installSherpaRuntime).not.toHaveBeenCalled();
    expect(sherpa.ensureParakeetModel).not.toHaveBeenCalled();
  });

  it("stops with exit 130 when Ctrl-C stops the runtime check before any listener runs", async () => {
    sherpa.installSherpaRuntime.mockRejectedValue(new sherpa.DecodeCancelled("cancelled"));
    const { exitCode, threw, out } = await install();
    expect(exitCode).toBe(130);
    expect(threw).toBe(false);
    expect(out).toMatchObject({
      ok: false,
      error: expect.objectContaining({ message: expect.stringMatching(/cancelled/) }),
    });
  });

  it("stops with exit 130 when cancelled mid-download", async () => {
    sherpa.ensureParakeetModel.mockImplementation(async ({ signal }: { signal: AbortSignal }) => {
      cancel.abort();
      signal.throwIfAborted();
    });
    const { exitCode, threw, out } = await install();
    expect(exitCode).toBe(130);
    expect(threw).toBe(false);
    expect(out).toMatchObject({
      ok: false,
      error: expect.objectContaining({ message: expect.stringMatching(/cancelled/) }),
    });
    expect(sherpa.installSherpaRuntime).toHaveBeenCalledWith({ signal: cancel.signal });
  });
});

describe("models list", () => {
  const smallEn = { model: "small.en", path: "/cache/whisper/models/ggml-small.en.bin" };

  beforeEach(() => {
    vi.clearAllMocks();
    cache.dir = mkdtempSync(join(tmpdir(), "hf-models-"));
    consumeCommandResult();
    vi.spyOn(console, "log").mockImplementation(() => {});
    sherpa.sherpaUnsupportedReason.mockReturnValue(null);
    sherpa.sherpaParakeetInstalled.mockReturnValue(true);
    findParakeet.mockReturnValue(undefined);
    manager.listWhisperModels.mockReturnValue([smallEn]);
  });
  afterEach(() => vi.restoreAllMocks());

  const listJson = async () => {
    await runCommand(modelsCmd, { rawArgs: ["list", "--json"] });
    expect(consumeCommandResult().exitCode).toBe(0);
    return JSON.parse(String(vi.mocked(console.log).mock.calls.at(-1)?.[0]));
  };

  it("parses `models list --json` without a model name and prints the inventory", async () => {
    const { ok, models } = await listJson();
    expect(ok).toBe(true);
    expect(models.slice(0, 2)).toEqual([
      {
        engine: "parakeet",
        model: "parakeet-tdt-0.6b-v3",
        usedBy: "transcribe",
        installed: true,
        runner: "sherpa",
        path: sherpa.PARAKEET_MODEL_DIR,
      },
      {
        engine: "whisper",
        model: "small.en",
        usedBy: "transcribe",
        installed: true,
        path: smallEn.path,
      },
    ]);
  });

  it("reports Parakeet as not installed, with the reason, where this system cannot run it", async () => {
    sherpa.sherpaUnsupportedReason.mockReturnValue("Parakeet needs glibc 2.32 or newer.");
    manager.listWhisperModels.mockReturnValue([]);
    expect((await listJson()).models[0]).toEqual(
      expect.objectContaining({
        engine: "parakeet",
        installed: false,
        unsupported: "Parakeet needs glibc 2.32 or newer.",
      }),
    );
    expect(sherpa.sherpaParakeetInstalled).not.toHaveBeenCalled();
  });

  it("counts Parakeet as installed through parakeet-mlx, as transcribe would run it", async () => {
    sherpa.sherpaUnsupportedReason.mockReturnValue("Parakeet needs glibc 2.32 or newer.");
    findParakeet.mockReturnValue("/venv/bin/parakeet-mlx");
    expect((await listJson()).models[0]).toEqual({
      engine: "parakeet",
      model: "parakeet-tdt-0.6b-v3",
      usedBy: "transcribe",
      installed: true,
      runner: "parakeet-mlx",
    });
  });

  // fails without the fix: only the speech models were listed, not Kokoro or the cutout model.
  it("lists the models tts, remove-background, catalog search and measure download, with their state", async () => {
    manager.listWhisperModels.mockReturnValue([]);
    put("tts/kokoro-v1.0.onnx", 4);
    put("tts/voices-v1.0.bin", 2);
    put("cutout/u2net_human_seg.onnx", 2); // short: an interrupted download is not installed
    put("bge/model.onnx", 1);
    const rows = (await listJson()).models.slice(1);
    expect(rows).toEqual([
      {
        engine: "kokoro",
        model: "kokoro-v1.0",
        usedBy: "tts",
        installed: true,
        path: join(cache.dir, "tts"),
      },
      {
        engine: "u2net",
        model: "u2net_human_seg",
        usedBy: "remove-background",
        installed: false,
        path: join(cache.dir, "cutout"),
      },
      expect.objectContaining({ engine: "bge", usedBy: "catalog search", installed: true }),
      expect.objectContaining({ engine: "mediapipe", usedBy: "measure hands", installed: false }),
      expect.objectContaining({ engine: "opencv", usedBy: "measure face", installed: false }),
    ]);
  });

  it("tells people which command downloads a model that is not there yet", async () => {
    manager.listWhisperModels.mockReturnValue([]);
    await runCommand(modelsCmd, { rawArgs: ["list"] });
    const printed = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(printed).toMatch(/kokoro-v1\.0\s+tts\s+not installed: downloads on the first tts/);
    expect(printed).toContain("u2net_human_seg");
  });
});

describe("models list for people", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cache.dir = mkdtempSync(join(tmpdir(), "hf-models-"));
    consumeCommandResult();
    sherpa.sherpaUnsupportedReason.mockReturnValue(null);
    sherpa.sherpaParakeetInstalled.mockReturnValue(true);
    findParakeet.mockReturnValue(undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  // fails without the fix: a model file's name is printed as it is on disk.
  it("shows control characters in a model name as text", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    manager.listWhisperModels.mockReturnValue([
      { model: "sm\u001b[2J\u0007all", path: "/cache/whisper/models/ggml-odd.bin" },
    ]);
    await runCommand(modelsCmd, { rawArgs: ["list"] });
    const printed = log.mock.calls.flat().join("\n");
    expect(printed).toContain("sm\\x1b[2J\\x07all");
    expect(printed).not.toContain("\u001b[2J");
  });

  // fails without the fix: the words after `models` are printed as they were typed.
  it("shows control characters in an unknown action as text", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      modelsCmd.run!({ args: { action: "li\u001b[2J\u0007st", json: false } } as never),
    ).rejects.toThrow();
    const printed = error.mock.calls.flat().join("\n");
    expect(printed).toContain("li\\x1b[2J\\x07st");
    expect(printed).not.toContain("\u001b[2J");
  });
});
