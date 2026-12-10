import {
  existsSync,
  linkSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createStagingDir } from "@hyperframes/core/atomic-file";
import { trustedCacheRoot } from "@hyperframes/core/cache-dir";
import { cpuBudget, hostCpuCount } from "./systemMemory.js";

const SWIFTSHADER_DEFAULT_MAX_THREADS = 16;
const SWIFTSHADER_INI = "SwiftShader.ini";
const SWIFTSHADER_LIB = "libvk_swiftshader.so";

export function usesSwiftShaderArgs(args: readonly string[]): boolean {
  return args.some(
    (arg) => arg === "--use-angle=swiftshader" || arg === "--use-vulkan=swiftshader",
  );
}

export function swiftShaderThreadsForArgs(
  args: readonly string[],
  workerCount?: number,
): number | undefined {
  return usesSwiftShaderArgs(args) ? resolveSwiftShaderThreadCount(workerCount ?? 1) : undefined;
}

/** Per-browser SwiftShader Marl thread cap on Linux; undefined when the default already fits. */
export function resolveSwiftShaderThreadCount(
  workerCount: number,
  budget: number = cpuBudget(),
  hostCpus: number = hostCpuCount(),
  platform: NodeJS.Platform = process.platform,
): number | undefined {
  if (platform !== "linux") return undefined;
  const workers = Math.max(1, Math.floor(workerCount));
  const target = Math.max(1, Math.floor(budget / workers));
  const defaultThreads = Math.min(
    SWIFTSHADER_DEFAULT_MAX_THREADS,
    Math.max(1, Math.floor(hostCpus)),
  );
  return target < defaultThreads ? target : undefined;
}

const shimExeByKey = new Map<string, string>();
const createdShimDirs = new Set<string>();
let exitHookRegistered = false;

function cleanupSwiftShaderShims(): void {
  for (const dir of createdShimDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on process exit.
    }
  }
  createdShimDirs.clear();
  shimExeByKey.clear();
}

function registerExitCleanup(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", cleanupSwiftShaderShims);
}

function populateShimDir(
  shimDir: string,
  realDir: string,
  realExe: string,
  exeName: string,
  threadCount: number,
): string {
  const shimExe = join(shimDir, exeName);
  linkSync(realExe, shimExe);
  for (const entry of readdirSync(realDir)) {
    if (entry === exeName || entry === SWIFTSHADER_INI) continue;
    symlinkSync(join(realDir, entry), join(shimDir, entry));
  }
  writeFileSync(join(shimDir, SWIFTSHADER_INI), `[Processor]\nThreadCount=${threadCount}\n`);
  return shimExe;
}

function candidateShimParents(realDir: string, explicitParents?: readonly string[]): string[] {
  if (explicitParents) return [...new Set(explicitParents)];
  const candidates = [tmpdir()];
  try {
    candidates.push(trustedCacheRoot());
  } catch {
    // Cache root unavailable; fall through to the browser's own parent directory.
  }
  candidates.push(dirname(realDir));
  return [...new Set(candidates)];
}

function tryCreateShimInParent(
  parent: string,
  realDir: string,
  realExe: string,
  exeName: string,
  threadCount: number,
): string | undefined {
  if (!existsSync(parent)) return undefined;
  let shimDir: string | undefined;
  try {
    shimDir = createStagingDir(parent, "hf-swiftshader-");
    const shimExe = populateShimDir(shimDir, realDir, realExe, exeName, threadCount);
    registerExitCleanup();
    createdShimDirs.add(shimDir);
    return shimExe;
  } catch {
    if (shimDir) {
      try {
        rmSync(shimDir, { recursive: true, force: true });
      } catch {
        // Ignore partial cleanup errors and try the next candidate parent.
      }
    }
    return undefined;
  }
}

function resolveRealSwiftShaderBundle(
  executablePath: string,
): { realExe: string; realDir: string } | undefined {
  try {
    const realExe = realpathSync(executablePath);
    const realDir = dirname(realExe);
    return existsSync(join(realDir, SWIFTSHADER_LIB)) ? { realExe, realDir } : undefined;
  } catch {
    return undefined;
  }
}

/** Hardlink launcher beside a private SwiftShader.ini so ANGLE reads ThreadCount without touching the install dir. */
export function prepareSwiftShaderLaunchExecutable(
  executablePath: string | undefined,
  threadCount: number | undefined,
  options?: { platform?: NodeJS.Platform; candidateParents?: readonly string[] },
): string | undefined {
  if (!executablePath || !threadCount || threadCount < 1) return executablePath;
  if ((options?.platform ?? process.platform) !== "linux") return executablePath;

  const bundle = resolveRealSwiftShaderBundle(executablePath);
  if (!bundle) return executablePath;

  const key = `${bundle.realExe}\0${threadCount}`;
  const cached = shimExeByKey.get(key);
  if (cached && existsSync(cached)) return cached;

  const exeName = basename(bundle.realExe);
  for (const parent of candidateShimParents(bundle.realDir, options?.candidateParents)) {
    const shimExe = tryCreateShimInParent(
      parent,
      bundle.realDir,
      bundle.realExe,
      exeName,
      threadCount,
    );
    if (shimExe) {
      shimExeByKey.set(key, shimExe);
      return shimExe;
    }
  }
  return executablePath;
}

/** Test-only: remove all cached SwiftShader shim directories. */
export function _resetSwiftShaderShimCacheForTests(): void {
  cleanupSwiftShaderShims();
}
