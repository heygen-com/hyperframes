// fallow-ignore-file code-duplication complexity
import { runsWithoutInstallPrompt } from "../utils/appleStubs.js";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { platform } from "node:os";
import { dirname, join } from "node:path";
import { findFFmpeg } from "../browser/ffmpeg.js";
import { downloadFile } from "../utils/download.js";
import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { stoppableExecFile } from "../utils/stoppableExecFile.js";
import { sourceBuildEnv } from "./buildEnv.js";
import { verifies, type ModelFile } from "./modelFile.js";
import {
  assertPrivateCachePath,
  ensurePrivateCacheDir,
  foreignWritableTree,
  hyperframesCacheDir,
  sealCacheInstall,
  trustedCacheRoot,
} from "@hyperframes/core/cache-dir";
import { findTrustedExecutable } from "@hyperframes/parsers/ff-binaries";

const MODELS_DIR = hyperframesCacheDir("whisper", "models");
const DEFAULT_MODEL = "small.en";

export type WhisperSource = "env" | "system" | "brew" | "build";

export interface WhisperResult {
  executablePath: string;
  source: WhisperSource;
}

// A missing/uninstallable whisper-cpp is an environment prerequisite gap (no
// binary, no Homebrew, no compiler toolchain), not a transcription bug. Callers
// that treat captions as optional (init, skill pipelines) skip on this and keep
// going; explicit `transcribe` still fails, but it is reported as a setup
// condition rather than a command crash.
export class WhisperUnavailableError extends Error {
  readonly code = "WHISPER_UNAVAILABLE" as const;
  constructor(message: string) {
    super(message);
    this.name = "WhisperUnavailableError";
  }
}

export function isWhisperUnavailable(err: unknown): err is WhisperUnavailableError {
  if (err instanceof WhisperUnavailableError) return true;
  return err instanceof Error && "code" in err && err.code === "WHISPER_UNAVAILABLE";
}

const MODEL_REVISION = "5359861c739e955e79d9a303bcbc70fb988958b1";
const ONE_PLAIN_FILE_NAME_PART = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function getModelUrl(model: string): string {
  return `https://huggingface.co/ggerganov/whisper.cpp/resolve/${MODEL_REVISION}/ggml-${model}.bin`;
}

const pinned = (model: string, bytes: number, sha256: string): [string, ModelFile] => [
  model,
  { name: `ggml-${model}.bin`, bytes, sha256 },
];

/** Sizes and sha256 at MODEL_REVISION; a model not listed here is used as downloaded. */
const PINNED_MODELS: ReadonlyMap<string, ModelFile> = new Map([
  pinned("tiny", 77_691_713, "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21"),
  pinned("tiny.en", 77_704_715, "921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f"),
  pinned("base", 147_951_465, "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe"),
  pinned(
    "base.en",
    147_964_211,
    "a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002",
  ),
  pinned("small", 487_601_967, "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b"),
  pinned(
    "small.en",
    487_614_201,
    "c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d",
  ),
  pinned(
    "medium",
    1_533_763_059,
    "6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208",
  ),
  pinned(
    "medium.en",
    1_533_774_781,
    "cc37e93478338ec7700281a7ac30a10128929eb8f427dda2e865faa8f6da4356",
  ),
  pinned(
    "large-v1",
    3_094_623_691,
    "7d99f41a10525d0206bddadd86760181fa920438b6b33237e3118ff6c83bb53d",
  ),
  pinned(
    "large-v2",
    3_094_623_691,
    "9a423fe4d40c82774b6af34115b8b935f34152246eb19e80e376071d3f999487",
  ),
  pinned(
    "large-v3",
    3_095_033_483,
    "64d182b440b98d5203c4f9bd541544d84c605196c4f7b845dfa11fb23594d1e2",
  ),
  pinned(
    "large-v3-turbo",
    1_624_555_275,
    "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69",
  ),
]);

export function pinnedWhisperModel(model: string): ModelFile | undefined {
  return PINNED_MODELS.get(model);
}

// --- Find helpers -----------------------------------------------------------

function findFromEnv(): WhisperResult | undefined {
  const envPath = process.env["HYPERFRAMES_WHISPER_PATH"];
  if (envPath && existsSync(envPath)) {
    return { executablePath: envPath, source: "env" };
  }
  return undefined;
}

function findFromSystem(): WhisperResult | undefined {
  // `whisper` is the OpenAI Python CLI; only whisper.cpp's binary accepts our flags.
  const path = findTrustedExecutable("whisper-cli");
  if (path) return { executablePath: path, source: "system" };

  // Check brew paths directly on macOS
  if (platform() === "darwin") {
    for (const p of ["/opt/homebrew/bin/whisper-cli", "/usr/local/bin/whisper-cli"]) {
      if (existsSync(p)) return { executablePath: p, source: "system" };
    }
  }

  return undefined;
}

// --- Build from source ------------------------------------------------------

const CODE_ROOT = trustedCacheRoot();
const BUILD_DIR = join(CODE_ROOT, "whisper", "whisper.cpp");
const WHISPER_REPO = "https://github.com/ggml-org/whisper.cpp.git";
// A reviewed release, checked by commit after the clone, so a moved tag is never built or run.
const WHISPER_TAG = "v1.9.5";
const WHISPER_COMMIT = "d1be6fde11ac6e0407606b4e42fe72d34add8037";

function assertPinnedCheckout(git: string): void {
  const head = execFileSync(git, ["rev-parse", "HEAD"], {
    cwd: BUILD_DIR,
    env: sourceBuildEnv(BUILD_DIR),
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 10_000,
    windowsHide: true,
  }).trim();
  if (head === WHISPER_COMMIT) return;
  rmSync(BUILD_DIR, { recursive: true, force: true });
  throw new Error(
    `whisper.cpp ${WHISPER_TAG} resolved to commit ${head}, not the reviewed ${WHISPER_COMMIT}; refusing to build it`,
  );
}

function findBuiltBinary(): WhisperResult | undefined {
  // Windows (Visual Studio generator) writes bin/Release/whisper-cli.exe, not bin/whisper-cli.
  const exe = platform() === "win32" ? ".exe" : "";
  for (const p of [
    join(BUILD_DIR, "build", "bin", "Release", `whisper-cli${exe}`),
    join(BUILD_DIR, "build", "bin", `whisper-cli${exe}`),
    join(BUILD_DIR, "build", `whisper-cli${exe}`),
  ]) {
    if (existsSync(p) && !foreignWritableTree(BUILD_DIR, CODE_ROOT))
      return { executablePath: p, source: "build" };
  }
  return undefined;
}

async function buildFromSource(
  { git, cmake, generator }: BuildTools,
  onProgress?: (msg: string) => void,
  signal?: AbortSignal,
): Promise<WhisperResult> {
  ensurePrivateCacheDir(dirname(BUILD_DIR), CODE_ROOT);
  // Clean stale builds — if BUILD_DIR exists but has no binary, nuke and re-clone
  if (existsSync(BUILD_DIR) && !findBuiltBinary()) {
    rmSync(BUILD_DIR, { recursive: true, force: true });
  }

  if (!existsSync(BUILD_DIR)) {
    onProgress?.("Downloading whisper.cpp...");
    ensurePrivateCacheDir(BUILD_DIR, CODE_ROOT);
    await stoppableExecFile(
      git,
      ["clone", "--depth", "1", "--branch", WHISPER_TAG, WHISPER_REPO, "."],
      {
        cwd: BUILD_DIR,
        stdio: "ignore",
        timeout: 60_000,
        env: sourceBuildEnv(BUILD_DIR),
        signal,
      },
    );
    assertPinnedCheckout(git);
  }

  onProgress?.("Building whisper.cpp (this may take a minute)...");
  sealCacheInstall(BUILD_DIR, CODE_ROOT);
  assertPrivateCachePath(BUILD_DIR, CODE_ROOT);
  const configureArgs = generator ? ["-B", "build", "-G", generator] : ["-B", "build"];
  try {
    await stoppableExecFile(cmake, configureArgs, {
      cwd: BUILD_DIR,
      env: sourceBuildEnv(BUILD_DIR),
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 120_000,
      signal,
    });
    await stoppableExecFile(cmake, ["--build", "build", "--config", "Release", "-j"], {
      cwd: BUILD_DIR,
      env: sourceBuildEnv(BUILD_DIR),
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 300_000,
      signal,
    });
  } catch (err: unknown) {
    // Build failed — capture diagnostics, then clean up so next attempt starts fresh
    let detail = "";
    if (err && typeof err === "object" && "stderr" in err) {
      const stderr = String(err.stderr).trim();
      if (stderr) detail = `\n${stderr.slice(-500)}`;
    }
    rmSync(BUILD_DIR, { recursive: true, force: true });
    throw new Error(
      `whisper-cpp build failed. Ensure cmake, make, and C/C++ compilers are installed.${detail}`,
    );
  }

  sealCacheInstall(BUILD_DIR, CODE_ROOT);
  assertPrivateCachePath(BUILD_DIR, CODE_ROOT);
  const result = findBuiltBinary();
  if (!result) throw new Error("Build completed but whisper-cli not found");
  return result;
}

// --- Public API -------------------------------------------------------------

export function findWhisper(): WhisperResult | undefined {
  return findFromEnv() ?? findFromSystem() ?? findBuiltBinary();
}

export function listWhisperModels(): { model: string; path: string }[] {
  if (!existsSync(MODELS_DIR)) return [];
  return readdirSync(MODELS_DIR)
    .flatMap((file) => {
      const model = /^ggml-(.+)\.bin$/.exec(file)?.[1];
      const path = join(MODELS_DIR, file);
      return model && existsSync(path) ? [{ model, path }] : [];
    })
    .sort((a, b) => a.model.localeCompare(b.model));
}

export function getInstallInstructions(): string {
  if (platform() === "darwin") {
    return "brew install whisper-cpp";
  }
  if (platform() === "linux") {
    return "sudo apt install whisper.cpp (Ubuntu 26.04+/Debian testing+), or sudo apt-get install -y git cmake build-essential (older Debian/Ubuntu; other distros: git, cmake, make and C/C++ compilers) so hyperframes transcribe builds whisper.cpp on first use, or set HYPERFRAMES_WHISPER_PATH to whisper-cli (see https://github.com/ggml-org/whisper.cpp#building)";
  }
  if (platform() === "win32") {
    return 'winget install -e --id Git.Git && winget install -e --id Kitware.CMake && winget install -e --id Microsoft.VisualStudio.2022.BuildTools --override "--passive --add Microsoft.VisualStudio.Workload.VCTools", then run hyperframes transcribe in a new terminal (or set HYPERFRAMES_WHISPER_PATH to the whisper-cli.exe in whisper-bin-x64.zip from https://github.com/ggml-org/whisper.cpp/releases)';
  }
  return "See https://github.com/ggml-org/whisper.cpp#building";
}

interface BuildTools {
  git: string;
  cmake: string;
  generator?: "Ninja";
}

interface BuildToolsCheck {
  ready: BuildTools | null;
  missing: string[];
}

type WhisperAutoInstallMethod = "brew" | "build" | null;

function trustedGit(): string | undefined {
  const git = findTrustedExecutable("git");
  return git !== undefined && runsWithoutInstallPrompt(git) ? git : undefined;
}

function findAnyTrustedExecutable(names: readonly string[]): string | undefined {
  for (const name of names) {
    const found = findTrustedExecutable(name);
    if (found) return found;
  }
  return undefined;
}

function checkBuildTools(): BuildToolsCheck {
  const os = platform();
  const git = trustedGit();
  const cmake = findTrustedExecutable("cmake");
  if (os === "win32") {
    if (git && cmake) return { ready: { git, cmake }, missing: [] };
    return {
      ready: null,
      missing: [!git && "git", !cmake && "cmake"].filter((tool): tool is string => Boolean(tool)),
    };
  }
  if (os === "darwin") {
    const clt = runsWithoutInstallPrompt("cc");
    if (git && cmake && clt) return { ready: { git, cmake }, missing: [] };
    return {
      ready: null,
      missing: [!git && "git", !cmake && "cmake", !clt && "cc"].filter((tool): tool is string =>
        Boolean(tool),
      ),
    };
  }
  const cCompiler = findAnyTrustedExecutable(["cc", "gcc", "clang"]);
  const cxxCompiler = findAnyTrustedExecutable(["c++", "g++", "clang++"]);
  const make = findTrustedExecutable("make");
  const ninja = make ? undefined : findTrustedExecutable("ninja");
  const buildProgram = make ?? ninja;
  if (git && cmake && cCompiler && cxxCompiler && buildProgram) {
    return {
      ready: ninja ? { git, cmake, generator: "Ninja" } : { git, cmake },
      missing: [],
    };
  }
  const missing = [
    !git && "git",
    !cmake && "cmake",
    !cCompiler && "cc",
    !cxxCompiler && "c++",
    !buildProgram && "make",
  ].filter((tool): tool is string => Boolean(tool));
  return { ready: null, missing };
}

function joinMissingTools(tools: readonly string[]): string {
  if (tools.length <= 1) return tools[0] ?? "";
  return `${tools.slice(0, -1).join(", ")} and ${tools[tools.length - 1]}`;
}

export function whisperAutoInstallMethod(): WhisperAutoInstallMethod {
  if (platform() === "darwin" && findTrustedExecutable("brew")) {
    return "brew";
  }
  // Windows cmake needs Visual Studio Build Tools (not on PATH), so git + cmake alone do not confirm auto-build.
  if (platform() === "win32") return null;
  return checkBuildTools().ready ? "build" : null;
}

export async function ensureWhisper(options?: {
  installRuntime?: boolean;
  onProgress?: (msg: string) => void;
  /** Aborting it stops an install in progress and rejects with the reason, trying nothing else. */
  signal?: AbortSignal;
}): Promise<WhisperResult> {
  const signal = options?.signal;
  // 1. Already installed?
  const existing = findWhisper();
  if (existing) return existing;
  if (options?.installRuntime === false) {
    throw new WhisperUnavailableError(
      "whisper-cpp not found; runtime installation is disabled by --no-runtime-install.",
    );
  }

  // What each attempt hit, so the final error names the real cause instead of a bare install hint.
  const causes: string[] = [];
  const why = (err: unknown) => (err instanceof Error ? err.message : String(err)).trim();

  // 2. Try brew (macOS, fastest — pre-built bottle)
  const brew = platform() === "darwin" ? findTrustedExecutable("brew") : undefined;
  if (brew) {
    options?.onProgress?.("Installing whisper-cpp via Homebrew...");
    try {
      await stoppableExecFile(brew, ["install", "whisper-cpp"], {
        stdio: "ignore",
        timeout: 300_000,
        signal,
      });
      const installed = findFromSystem();
      if (installed) return { ...installed, source: "brew" };
    } catch (err) {
      causes.push(`brew install whisper-cpp failed: ${why(err)}`);
    }
    signal?.throwIfAborted();
  }

  // 3. Build from source (needs git + cmake + C compiler)
  const buildTools = checkBuildTools();
  if (buildTools.ready) {
    try {
      return await buildFromSource(buildTools.ready, options?.onProgress, signal);
    } catch (err) {
      causes.push(why(err));
    }
    signal?.throwIfAborted();
  } else {
    causes.push(
      `cannot build whisper.cpp: ${joinMissingTools(buildTools.missing)} not found on PATH`,
    );
  }

  // 4. Give up — tell the user why and how
  throw new WhisperUnavailableError(
    `whisper-cpp not found (${causes.join("; ")}). Install: ${getInstallInstructions()}`,
  );
}

export async function ensureModel(
  model: string = DEFAULT_MODEL,
  options?: {
    signal?: AbortSignal;
    onProgress?: (message: string) => void;
    onDownloadProgress?: (receivedBytes: number, totalBytes: number | null) => void;
  },
): Promise<string> {
  if (!ONE_PLAIN_FILE_NAME_PART.test(model)) {
    throw new Error(
      `"${model}" is not a whisper model name. Use a name such as small.en or large-v3-turbo.`,
    );
  }
  const modelPath = join(MODELS_DIR, `ggml-${model}.bin`);
  const pin = PINNED_MODELS.get(model);
  ensurePrivateCacheDir(MODELS_DIR, hyperframesCacheDir());
  const cachedBytes = statSync(modelPath, { throwIfNoEntry: false })?.size;
  if (
    cachedBytes !== undefined &&
    (!pin || (cachedBytes === pin.bytes && (await cachedCopyVerified(modelPath, pin))))
  )
    return modelPath;

  rmSync(modelPath, { force: true });
  rmSync(verifiedMarker(modelPath), { force: true });
  options?.onProgress?.(
    cachedBytes === undefined
      ? `Downloading model ${model}...`
      : `Model ${model} does not match its pinned copy; downloading it again...`,
  );
  await downloadFile(getModelUrl(model), modelPath, {
    signal: options?.signal,
    onProgress: options?.onDownloadProgress,
    verify: async (path) => {
      if (pin && !(await verifies(path, pin))) {
        throw new Error(
          `${pin.name} did not match its pinned size and sha256, so it was discarded. Re-run to retry.`,
        );
      }
    },
  });
  if (pin) replaceFileAtomically(verifiedMarker(modelPath), verifiedStamp(modelPath, pin));
  return modelPath;
}

const verifiedMarker = (modelPath: string) => `${modelPath}.verified`;

function verifiedStamp(modelPath: string, pin: ModelFile): string {
  const { size, mtimeMs, ino } = statSync(modelPath);
  return `${pin.sha256} ${size} ${mtimeMs} ${ino}`;
}

const readStamp = (marker: string) => {
  try {
    return readFileSync(marker, "utf8");
  } catch {
    return undefined;
  }
};

async function cachedCopyVerified(modelPath: string, pin: ModelFile): Promise<boolean> {
  const marker = verifiedMarker(modelPath);
  const stamp = verifiedStamp(modelPath, pin);
  if (readStamp(marker) === stamp) return true;
  if (!(await verifies(modelPath, pin))) return false;
  replaceFileAtomically(marker, stamp);
  return true;
}

export function hasFFmpeg(): boolean {
  return findFFmpeg() !== undefined;
}

export { MODELS_DIR, DEFAULT_MODEL };
