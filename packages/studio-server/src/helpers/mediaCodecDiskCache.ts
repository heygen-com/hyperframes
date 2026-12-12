import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import { replaceFileAtomicallyAsync } from "@hyperframes/core/atomic-file";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { ffmpegHasHdrFilters } from "./hdrFilters.js";
import {
  mkdirOwnedWithinProjectAsync,
  projectRelativePath,
  readProjectCacheFileAsync,
  realFilePath,
  realpath,
  resolveWithinProject,
} from "./safePath.js";
import type { AssetCodecFacts, CachedAssetProbe, MediaCodecProbeCache } from "./mediaCodecMap.js";

const CACHE_DIR = ".hyperframes";
const CACHE_FILE = "media-codec-cache.json";
const CACHE_VERSION = 2;
const MAX_CACHE_BYTES = 2 * 1024 * 1024;
const MAX_DISK_ENTRIES = 512;
const VERSION_TIMEOUT_MS = 2_000;

interface DiskCachePayload {
  v: number;
  env: string;
  entries: Record<string, { target: string; version: string; facts: AssetCodecFacts | null }>;
}

const hydrated = new WeakMap<MediaCodecProbeCache, Set<string>>();
const envKeyCache = new Map<string, Promise<string>>();

function binaryIdentity(binPath: string | null | undefined): string {
  if (!binPath) return "missing";
  try {
    const resolved = realpath(binPath);
    const st = statSync(resolved, { bigint: true });
    return `${resolved}:${st.size}:${st.mtimeNs}`;
  } catch {
    return `${binPath}:unstat`;
  }
}

function readBinaryBanner(binPath: string | null | undefined): Promise<string> {
  if (!binPath) return Promise.resolve("");
  return new Promise((resolveBanner) => {
    let stdout = "";
    let settled = false;
    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveBanner(value);
    };
    const proc = spawn(binPath, ["-version"], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      proc.kill();
      finish("");
    }, VERSION_TIMEOUT_MS);
    timer.unref?.();
    proc.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 4096) stdout += chunk.toString("utf-8");
    });
    proc.on("error", () => finish(""));
    proc.on("close", (code) => {
      if (code !== 0) return finish("");
      const lines = stdout
        .split(/\r?\n/)
        .filter((line) => /^(?:ff(?:mpeg|probe) version|configuration:)/i.test(line.trim()))
        .slice(0, 2);
      finish(lines.join("\n"));
    });
  });
}

export function resolveMediaProbeEnvKey(
  ffmpegPath = findFfBinary("ffmpeg"),
  ffprobePath = findFfBinary("ffprobe"),
): Promise<string> {
  const id = `${binaryIdentity(ffmpegPath)}\0${binaryIdentity(ffprobePath)}`;
  const cached = envKeyCache.get(id);
  if (cached) return cached;
  const pending = Promise.all([
    readBinaryBanner(ffmpegPath),
    readBinaryBanner(ffprobePath),
    ffmpegPath ? ffmpegHasHdrFilters(ffmpegPath) : Promise.resolve(false),
  ]).then(([ffmpegBanner, ffprobeBanner, hdr]) =>
    createHash("sha256")
      .update(`${id}\n${ffmpegBanner}\n${ffprobeBanner}\nhdr=${hdr ? 1 : 0}`)
      .digest("hex")
      .slice(0, 24),
  );
  envKeyCache.set(id, pending);
  return pending;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isValidSourceFacts(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    isFiniteNumber(value.width) &&
    isFiniteNumber(value.height) &&
    isFiniteNumber(value.bitDepth) &&
    isFiniteNumber(value.bitrate)
  );
}

function isValidCodecFacts(value: unknown): value is AssetCodecFacts {
  if (!isRecord(value)) return false;
  const required =
    typeof value.codecName === "string" &&
    typeof value.browserHostile === "boolean" &&
    typeof value.hasAlpha === "boolean";
  if (!required) return false;
  return (
    isNullableString(value.representativeMime) &&
    isOptionalString(value.pixelFormat) &&
    (value.source === undefined || isValidSourceFacts(value.source))
  );
}

function isValidDiskEntry(value: unknown): value is CachedAssetProbe {
  if (!isRecord(value)) return false;
  if (typeof value.target !== "string" || typeof value.version !== "string") return false;
  return value.facts === null || isValidCodecFacts(value.facts);
}

/** Loads persisted media codec probe entries for `projectDir` into `cache` once per cache instance. */
export async function hydrateProjectCodecCache(
  projectDir: string,
  cache: MediaCodecProbeCache,
  envKey?: string,
): Promise<void> {
  let seen = hydrated.get(cache);
  if (seen?.has(projectDir)) return;
  if (!seen) {
    seen = new Set();
    hydrated.set(cache, seen);
  }
  seen.add(projectDir);
  const [raw, expectedEnv] = await Promise.all([
    readProjectCacheFileAsync(projectDir, join(projectDir, CACHE_DIR, CACHE_FILE), MAX_CACHE_BYTES),
    envKey !== undefined ? Promise.resolve(envKey) : resolveMediaProbeEnvKey(),
  ]);
  if (!raw) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf-8"));
  } catch {
    return;
  }
  if (
    !isRecord(parsed) ||
    parsed.v !== CACHE_VERSION ||
    parsed.env !== expectedEnv ||
    !isRecord(parsed.entries)
  ) {
    return;
  }
  const realRoot = realFilePath(projectDir);
  let loaded = 0;
  for (const [relPath, entry] of Object.entries(parsed.entries)) {
    if (loaded >= MAX_DISK_ENTRIES) break;
    if (!isValidDiskEntry(entry)) continue;
    const absPath = resolveWithinProject(projectDir, relPath);
    const target = resolveWithinProject(realRoot, entry.target);
    if (!absPath || !target || cache.has(absPath)) continue;
    cache.set(absPath, { target, version: entry.version, facts: entry.facts });
    loaded++;
  }
}

/** `file` relative to `base` when it resolves back inside it, as hydration reads a key; else null. */
function ownRelativePath(base: string, file: string): string | null {
  const relPath = projectRelativePath(base, file);
  return relPath && resolveWithinProject(base, relPath) ? relPath : null;
}

/** Atomically persists steady codec probe entries of `projectDir`'s own files under `.hyperframes/`. A cache shared
 * with other projects keeps theirs out, a file linked from outside is not kept, and every path, the link target's too,
 * is project-relative, so the file names no place on this machine. */
export async function persistProjectCodecCache(
  projectDir: string,
  cache: MediaCodecProbeCache,
  envKey?: string,
): Promise<void> {
  const entries: DiskCachePayload["entries"] = {};
  const realRoot = realFilePath(projectDir);
  let count = 0;
  for (const [filePath, entry] of cache.entries()) {
    if (count >= MAX_DISK_ENTRIES) break;
    if (entry.retryAt !== undefined) continue;
    const relPath = ownRelativePath(projectDir, filePath);
    const target = ownRelativePath(realRoot, entry.target);
    if (!relPath || !target) continue;
    entries[relPath] = { target, version: entry.version, facts: entry.facts };
    count++;
  }
  if (count === 0) return;
  try {
    const [dir, env] = await Promise.all([
      (async () => {
        const target = join(projectDir, CACHE_DIR);
        await mkdirOwnedWithinProjectAsync(projectDir, target);
        return target;
      })(),
      envKey !== undefined ? Promise.resolve(envKey) : resolveMediaProbeEnvKey(),
    ]);
    const payload: DiskCachePayload = { v: CACHE_VERSION, env, entries };
    await replaceFileAtomicallyAsync(join(dir, CACHE_FILE), JSON.stringify(payload), 0o644);
  } catch {
    // Best-effort cache persistence; a read-only or symlinked project still runs from in-memory cache.
  }
}
