import { chmodSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { release, tmpdir } from "node:os";
import {
  assertPrivateCachePath,
  CacheFolderNotPrivate,
  ensurePrivateCacheDir,
  foreignWritablePath,
  foreignWritableTree,
  hyperframesCacheDir,
  sealCacheInstall,
} from "@hyperframes/core/cache-dir";
import { findTrustedExecutable } from "@hyperframes/parsers/ff-binaries";
import { downloadToFile } from "../cloud/download.js";
import { stoppableExecFile } from "../utils/stoppableExecFile.js";
import {
  COHERE_INSTALL,
  COHERE_MODEL,
  COHERE_MODEL_FILES,
  COHERE_MODEL_URL,
} from "./cohereModel.js";
import { verifies, type ModelFile } from "./modelFile.js";
import type { Word } from "./normalize.js";
import { emitWords } from "./progress.js";
import type { TranscribeProgress } from "./transcribe.js";

const mlxVersion = "0.32.4";
const audioVersion = "0.6.10";
const pip = {
  name: "pip-26.3.1-py3-none-any.whl",
  bytes: 1_951_159,
  sha256: "5a08f47025d7d2502ca1434017098ba9ad26ab253cbfde8065aa4accc0d22afb",
  path: "81/58/267b69da183283de67d6f1567dca30b7725f556a5a96451a096e426097e4",
};
const wheels = [
  {
    name: `mlx_audio-${audioVersion}-py3-none-any.whl`,
    bytes: 2_871_043,
    sha256: "8c98f8107a513e2a7de7a8ac0ad8d580e7683c9fa9c3afe714884da365303716",
    path: "e4/1d/4e1476463304e25151fc8a9435ca8f06e0e4034d47dcfb3837756e364c82",
  },
  {
    name: `mlx-${mlxVersion}-cp312-cp312-macosx_26_0_arm64.whl`,
    bytes: 667_622,
    sha256: "7928869076db6267ab3ebdb253b2c80be1e738b3032c783170bd1d59d460c578",
    path: "af/44/90bbdc3cdd120e1181f7c4f617ff996530159f2ea3ba3c08b83b08314d21",
  },
  {
    name: `mlx_metal-${mlxVersion}-py3-none-macosx_26_0_arm64.whl`,
    bytes: 78_106_861,
    sha256: "514df92d41a286895d2564b4b18f4da45096bd7a4a0c47e1042f345ad5a7f936",
    path: "2a/d6/4340ed6e184f71693d7f531c9ae55d677451351245760d71f8dd714dcbe5",
  },
];
const modelDir = () => hyperframesCacheDir("cohere", "transcribe-2.0-5bit");
const runtimeDir = () =>
  hyperframesCacheDir("cohere", `mlx-audio-${audioVersion}-mlx-${mlxVersion}`);
const pythonIn = (dir: string) => join(dir, "bin", "python");
const hasPython = (dir: string) =>
  lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true &&
  lstatSync(join(dir, "pyvenv.cfg"), { throwIfNoEntry: false })?.isFile() === true &&
  lstatSync(join(dir, "bin"), { throwIfNoEntry: false })?.isDirectory() === true &&
  lstatSync(pythonIn(dir), { throwIfNoEntry: false })?.isFile() === true;

function cohereUnsupportedReason(): string | undefined {
  if (
    process.platform !== "darwin" ||
    process.arch !== "arm64" ||
    Number.parseInt(release(), 10) < 25
  ) {
    return "Cohere Transcribe 2 requires native Apple silicon (arm64) on macOS 26 or later.";
  }
}

function installedFile(dir: string, file: ModelFile): boolean {
  const stat = lstatSync(join(dir, file.name), { throwIfNoEntry: false });
  return stat?.isFile() === true && stat.size === file.bytes;
}

export function cohereStatus() {
  const path = modelDir();
  const unsupported = cohereUnsupportedReason();
  const installed =
    !unsupported &&
    hasPython(runtimeDir()) &&
    COHERE_MODEL_FILES.every((file) => installedFile(path, file));
  return { path, installed, ...(unsupported && { unsupported }) };
}

async function python(
  executable: string,
  args: string[],
  cwd: string,
  signal: AbortSignal,
  timeout = 600_000,
): Promise<void> {
  await stoppableExecFile(executable, ["-I", ...args], {
    cwd,
    signal,
    timeout,
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, HF_HUB_OFFLINE: "1", PIP_CONFIG_FILE: "/dev/null" },
  });
}

async function probeRuntime(dir: string, signal: AbortSignal): Promise<boolean> {
  if (!hasPython(dir)) return false;
  try {
    const executable = runtimeExecutable(dir);
    await python(
      executable,
      [
        "-c",
        [
          "from importlib.metadata import version",
          "from mlx_audio.stt.models.cohere_asr_v2 import Model",
          "import mlx_audio.stt.generate",
          `assert version('mlx-audio') == '${audioVersion}' and version('mlx') == '${mlxVersion}'`,
        ].join("\n"),
      ],
      dir,
      signal,
      20_000,
    );
    return true;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

function runtimeExecutable(dir: string): string {
  const writable = foreignWritableTree(dir, hyperframesCacheDir());
  if (writable) throw new CacheFolderNotPrivate(writable);
  return pythonIn(dir);
}

async function fetchPinned(
  url: string,
  dir: string,
  file: ModelFile,
  signal: AbortSignal,
): Promise<boolean> {
  const dest = join(dir, file.name);
  const root = hyperframesCacheDir();
  ensurePrivateCacheDir(dirname(dest), root);
  if (
    installedFile(dir, file) &&
    !foreignWritablePath(dest, root) &&
    (await verifies(dest, file, signal))
  )
    return false;
  signal.throwIfAborted();
  const stage = mkdtempSync(join(dirname(dest), ".cohere-"));
  try {
    const output = join(stage, basename(file.name));
    await downloadToFile(url, output, { signal });
    if (!(await verifies(output, file, signal)))
      throw new Error(`${file.name} failed its size or SHA-256 check.`);
    signal.throwIfAborted();
    chmodSync(output, 0o600);
    renameSync(output, dest);
    return true;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function installRuntime(dir: string, signal: AbortSignal): Promise<boolean> {
  if (await probeRuntime(dir, signal)) return false;
  const base = findTrustedExecutable("python3.12") ?? findTrustedExecutable("python3");
  if (!base) throw new Error("Install a native Python 3.12 with venv support and retry.");
  await python(
    base,
    [
      "-c",
      "import sys, platform; assert sys.version_info[:2] == (3, 12) and platform.machine() == 'arm64', 'Cohere needs native Python 3.12'",
    ],
    dirname(dir),
    signal,
    10_000,
  );

  const stage = mkdtempSync(join(dirname(dir), ".cohere-runtime-"));
  const venv = join(stage, "venv");
  try {
    const wheelCache = join(dirname(dir), "wheels");
    for (const wheel of [pip, ...wheels]) {
      await fetchPinned(
        `https://files.pythonhosted.org/packages/${wheel.path}/${wheel.name}`,
        wheelCache,
        wheel,
        signal,
      );
    }
    await python(base, ["-m", "venv", "--copies", venv], stage, signal);
    await python(
      pythonIn(venv),
      ["-m", "pip", "--isolated", "install", "--no-index", "--no-deps", join(wheelCache, pip.name)],
      stage,
      signal,
    );
    await python(
      pythonIn(venv),
      [
        "-m",
        "pip",
        "--isolated",
        "install",
        "--no-cache-dir",
        "--only-binary=:all:",
        "--index-url",
        "https://pypi.org/simple",
        ...wheels.map((wheel) => join(wheelCache, wheel.name)),
      ],
      stage,
      signal,
    );
    sealCacheInstall(venv, hyperframesCacheDir());
    if (!(await probeRuntime(venv, signal)))
      throw new Error("The installed Cohere runtime could not load.");
    return await publishRuntime(venv, dir, signal);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function publishRuntime(venv: string, dir: string, signal: AbortSignal): Promise<boolean> {
  if (await probeRuntime(dir, signal)) return false;
  const stale = join(dirname(venv), "old");
  if (lstatSync(dir, { throwIfNoEntry: false })) renameSync(dir, stale);
  try {
    renameSync(venv, dir);
    return true;
  } catch (error) {
    if (!lstatSync(dir, { throwIfNoEntry: false }) && lstatSync(stale, { throwIfNoEntry: false })) {
      renameSync(stale, dir);
    }
    if (await probeRuntime(dir, signal)) return false;
    throw error;
  }
}

export async function installCohere(signal: AbortSignal, onStatus?: (message: string) => void) {
  const unsupported = cohereUnsupportedReason();
  if (unsupported) throw new Error(unsupported);
  const runtime = runtimeDir();
  ensurePrivateCacheDir(dirname(runtime), hyperframesCacheDir());
  if (lstatSync(runtime, { throwIfNoEntry: false }))
    assertPrivateCachePath(runtime, hyperframesCacheDir());
  onStatus?.("Checking the Cohere runtime...");
  let changed = await installRuntime(runtime, signal);
  onStatus?.("Verifying Cohere Transcribe 2 weights...");
  const model = modelDir();
  for (const file of COHERE_MODEL_FILES) {
    changed =
      (await fetchPinned(`${COHERE_MODEL_URL}/${file.name}`, model, file, signal)) || changed;
  }
  return { changed, runtimeDir: runtime, modelDir: model };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function timedWord(word: unknown, minimumStart: number): Word {
  if (!record(word)) throw new Error("Invalid Cohere word timing.");
  const { word: text, start, end } = word;
  if (typeof text !== "string" || !text.trim() || !finite(start) || !finite(end)) {
    throw new Error("Invalid Cohere word timing.");
  }
  if (start < minimumStart || end <= start) throw new Error("Invalid Cohere word timing.");
  return { text, start, end };
}

function segmentWords(segment: unknown): unknown[] {
  if (!record(segment) || typeof segment.text !== "string")
    throw new Error("Invalid Cohere segment.");
  if (!segment.text.trim()) return [];
  if (!Array.isArray(segment.words) || segment.words.length === 0) {
    throw new Error("Cohere returned speech without native word timing.");
  }
  return segment.words;
}

export function cohereWords(output: unknown): Word[] {
  if (!record(output) || !Array.isArray(output.segments)) throw new Error("Invalid Cohere output.");
  const words: Word[] = [];
  for (const segment of output.segments) {
    for (const word of segmentWords(segment)) words.push(timedWord(word, words.at(-1)?.start ?? 0));
  }
  return words;
}

export async function transcribeWithCohere(
  input: string,
  language: string,
  signal: AbortSignal,
  {
    onStatus,
    timeoutMs,
    onProgress,
  }: {
    onStatus?: (message: string) => void;
    timeoutMs?: number;
    onProgress?: (event: TranscribeProgress) => void;
  },
): Promise<{ words: Word[]; durationSeconds: number }> {
  const { path, installed, unsupported } = cohereStatus();
  if (unsupported) throw new Error(unsupported);
  if (!installed) throw new Error(`Cohere is missing or incomplete. Run: ${COHERE_INSTALL}.`);
  const executable = runtimeExecutable(runtimeDir());
  for (const file of COHERE_MODEL_FILES)
    assertPrivateCachePath(join(path, file.name), hyperframesCacheDir());
  const { getPreparedWavDurationSeconds, prepareWav, removePreparedWav } =
    await import("./transcribe.js");
  const workdir = mkdtempSync(join(tmpdir(), "hyperframes-cohere-"));
  let wav = input;
  try {
    wav = await prepareWav(input, onStatus, signal);
    const durationSeconds = getPreparedWavDurationSeconds(wav) ?? 0;
    const timeout = Math.min(
      2 ** 31 - 1,
      timeoutMs ?? Math.max(1_800_000, Math.ceil(durationSeconds * 2000)),
    );
    const output = join(workdir, "transcript");
    onStatus?.("Transcribing with Cohere Transcribe 2...");
    onProgress?.({
      type: "progress",
      phase: "transcription",
      model: COHERE_MODEL,
      status: "started",
      durationSeconds,
    });
    await python(
      executable,
      [
        "-m",
        "mlx_audio.stt.generate",
        "--model",
        path,
        "--audio",
        wav,
        "--language",
        language,
        "--format",
        "json",
        "--output-path",
        output,
        "--gen-kwargs",
        '{"transcript_mode":"verbatim","word_timestamps":true}',
      ],
      workdir,
      signal,
      timeout,
    );
    signal.throwIfAborted();
    const words = cohereWords(JSON.parse(readFileSync(`${output}.json`, "utf8")));
    if (onProgress && words.length > 0) emitWords(onProgress, COHERE_MODEL, words, durationSeconds);
    onProgress?.({
      type: "progress",
      phase: "transcription",
      model: COHERE_MODEL,
      status: "completed",
    });
    return { words, durationSeconds };
  } finally {
    removePreparedWav(wav, input);
    rmSync(workdir, { recursive: true, force: true });
  }
}
