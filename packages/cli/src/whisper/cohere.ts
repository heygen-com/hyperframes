import { chmodSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { release, tmpdir } from "node:os";
import { createStagingDir } from "@hyperframes/core/atomic-file";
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
import { sweepStaleStaging } from "../utils/optionalPackages.js";
import { stoppableExecFile } from "../utils/stoppableExecFile.js";
import { COHERE_MLX_RUNNER } from "./cohereMlx.js";
import {
  COHERE_INSTALL,
  COHERE_MODEL,
  COHERE_MODEL_FILES,
  COHERE_MODEL_URL,
} from "./cohereModel.js";
import { cohereWords } from "./cohereText.js";
import { COHERE_WHEELS } from "./cohereWheels.js";
import { verifies, type ModelFile } from "./modelFile.js";
import type { Word } from "./normalize.js";
import { emitWords } from "./progress.js";
import type { TranscribeProgress } from "./transcribe.js";

const modelDir = () => hyperframesCacheDir("cohere", "transcribe-2.0-5bit");
const runtimeDir = () => hyperframesCacheDir("cohere", "mlx-audio-0.6.10-lock1");
const pythonIn = (dir: string) => join(dir, "bin", "python");
const runtimeVersions = `from importlib.metadata import version
for package, expected in ${JSON.stringify(COHERE_WHEELS.map(({ name }) => name.split("-", 2)))}:
    actual = version(package)
    if actual != expected:
        raise ValueError(f"Cohere needs {package}=={expected}, found {actual}. Run: ${COHERE_INSTALL}.")
`;

function unavailableCache(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(String(error.code))
  );
}

function cacheStat(path: string) {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch (error) {
    if (unavailableCache(error)) return undefined;
    throw error;
  }
}

const hasPython = (dir: string) =>
  cacheStat(dir)?.isDirectory() === true &&
  cacheStat(join(dir, "pyvenv.cfg"))?.isFile() === true &&
  cacheStat(join(dir, "bin"))?.isDirectory() === true &&
  cacheStat(pythonIn(dir))?.isFile() === true;

function cohereUnsupportedReason(): string | undefined {
  if (
    process.platform !== "darwin" ||
    process.arch !== "arm64" ||
    Number.parseInt(release(), 10) < 25
  ) {
    return "Cohere Transcribe 2 requires native Apple silicon (arm64) on macOS 26 or later.";
  }
}

function installedFile(path: string, file: ModelFile): boolean {
  const stat = cacheStat(path);
  return (
    stat?.isFile() === true &&
    stat.size === file.bytes &&
    !foreignWritablePath(path, hyperframesCacheDir())
  );
}

const pinnedWeights = COHERE_MODEL_FILES.map(({ name }) => name).filter((name) =>
  name.endsWith(".safetensors"),
);

function unpinnedWeights(dir: string): string[] {
  return readdirSync(dir).filter(
    (file) => file.endsWith(".safetensors") && !pinnedWeights.includes(file),
  );
}

async function modelReady(dir: string, signal?: AbortSignal): Promise<boolean> {
  if (!cacheStat(dir)?.isDirectory() || foreignWritablePath(dir, hyperframesCacheDir()))
    return false;
  if (unpinnedWeights(dir).length > 0) return false;
  for (const file of COHERE_MODEL_FILES) {
    const path = join(dir, file.name);
    if (!installedFile(path, file) || !(await verifies(path, file, signal))) return false;
  }
  return true;
}

export async function cohereStatus() {
  const path = modelDir();
  const unsupported = cohereUnsupportedReason();
  if (unsupported) return { path, installed: false, unsupported };
  const signal = AbortSignal.any([]);
  const runtime = runtimeDir();
  try {
    const installed =
      hasPython(runtime) &&
      (await modelReady(path, signal)) &&
      (await probeRuntime(runtime, signal));
    return { path, installed };
  } catch (error) {
    if (unavailableCache(error)) return { path, installed: false };
    throw error;
  }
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
    await python(
      runtimeExecutable(dir),
      [
        "-c",
        runtimeVersions +
          "from mlx_audio.stt.models.cohere_asr_v2 import Model\nimport mlx_audio.stt.generate",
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

function installStage(dest: string): string {
  return createStagingDir(dirname(dest), `${basename(dest)}.tmp-${process.pid}-`);
}

async function fetchPinned(
  url: string,
  dir: string,
  file: ModelFile,
  signal: AbortSignal,
): Promise<boolean> {
  const dest = join(dir, file.name);
  ensurePrivateCacheDir(dirname(dest), hyperframesCacheDir());
  sweepStaleStaging(dest);
  if (installedFile(dest, file) && (await verifies(dest, file, signal))) return false;
  signal.throwIfAborted();
  const stage = installStage(dest);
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

async function verifiedWheels(dir: string, signal: AbortSignal): Promise<string[]> {
  const bootstrap = COHERE_WHEELS.find(({ name }) => name.startsWith("pip-"));
  if (!bootstrap) throw new Error("The Cohere runtime lock is missing pip.");
  const wheelCache = join(dirname(dir), "wheels");
  const wheels = [bootstrap, ...COHERE_WHEELS.filter((entry) => entry !== bootstrap)];
  for (const wheel of wheels) await fetchPinned(wheel.url, wheelCache, wheel, signal);
  return wheels.map(({ name }) => join(wheelCache, name));
}

async function installRuntime(dir: string, signal: AbortSignal): Promise<boolean> {
  sweepStaleStaging(dir);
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
  const stage = installStage(dir);
  try {
    const [pip, ...wheels] = await verifiedWheels(dir, signal);
    if (!pip) throw new Error("The Cohere runtime lock is empty.");
    const venv = join(stage, "venv");
    await python(base, ["-m", "venv", "--copies", venv], stage, signal);
    const executable = pythonIn(venv);
    const install = ["-m", "pip", "--isolated", "install", "--no-index", "--no-deps"];
    await python(executable, [...install, pip], stage, signal);
    await python(executable, [...install, ...wheels], stage, signal);
    await python(executable, ["-m", "pip", "--isolated", "check"], stage, signal);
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
  if (cacheStat(dir)) renameSync(dir, stale);
  try {
    renameSync(venv, dir);
    return true;
  } catch (error) {
    if (!cacheStat(dir) && cacheStat(stale)) renameSync(stale, dir);
    if (await probeRuntime(dir, signal)) return false;
    throw error;
  }
}

function repairModelLayout(model: string, signal: AbortSignal): boolean {
  let changed = false;
  for (const dir of [model, join(model, "alignment_tokenizer")]) {
    const stat = cacheStat(dir);
    if (stat && !stat.isDirectory()) {
      rmSync(dir, { force: true });
      changed = true;
    }
    ensurePrivateCacheDir(dir, hyperframesCacheDir());
  }
  for (const file of unpinnedWeights(model)) {
    signal.throwIfAborted();
    rmSync(join(model, file), { force: true });
    changed = true;
  }
  return changed;
}

export async function installCohere(signal: AbortSignal, onStatus?: (message: string) => void) {
  const unsupported = cohereUnsupportedReason();
  if (unsupported) throw new Error(unsupported);
  const runtime = runtimeDir();
  ensurePrivateCacheDir(dirname(runtime), hyperframesCacheDir());
  if (cacheStat(runtime)) assertPrivateCachePath(runtime, hyperframesCacheDir());
  onStatus?.("Checking the Cohere runtime...");
  const runtimeChanged = await installRuntime(runtime, signal);
  onStatus?.("Verifying Cohere Transcribe 2 weights...");
  const model = modelDir();
  let changed = repairModelLayout(model, signal) || runtimeChanged;
  for (const file of COHERE_MODEL_FILES) {
    changed =
      (await fetchPinned(`${COHERE_MODEL_URL}/${file.name}`, model, file, signal)) || changed;
  }
  return { changed, runtimeDir: runtime, modelDir: model };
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
  const unsupported = cohereUnsupportedReason();
  if (unsupported) throw new Error(unsupported);
  const path = modelDir();
  if (!hasPython(runtimeDir()) || !(await modelReady(path, signal))) {
    throw new Error(`Cohere is missing or incomplete. Run: ${COHERE_INSTALL}.`);
  }
  const executable = runtimeExecutable(runtimeDir());
  const { getPreparedWavDurationSeconds, prepareWav, removePreparedWav } =
    await import("./transcribe.js");
  const workdir = createStagingDir(tmpdir(), "hyperframes-cohere-");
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
        "-c",
        runtimeVersions + COHERE_MLX_RUNNER,
        path,
        wav,
        language,
        output,
        JSON.stringify(pinnedWeights),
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
