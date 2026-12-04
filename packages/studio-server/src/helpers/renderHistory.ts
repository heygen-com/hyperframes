import { lstatSync, readdirSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { readRenderDirectoryStats, type RenderDirectoryStats } from "./renderDirectoryStats.js";
import {
  isLinkFreeWithinProject,
  readProjectCacheFileAsync,
  resolveWithinProject,
} from "./safePath.js";

export const RENDER_FILE_EXTENSIONS = [".mp4", ".webm", ".mov", ".gif"] as const;
export const RENDER_FILE_PATTERN = /\.(mp4|webm|mov|gif)$/;
export type RenderArtifactKind = "file" | "directory";

interface RenderMeta {
  status?: unknown;
  durationMs?: unknown;
  audioLoweredDb?: unknown;
  kind?: unknown;
  outputName?: unknown;
  frameCount?: unknown;
  size?: unknown;
  audioSidecar?: unknown;
}

async function readRenderMeta(root: string, stem: string): Promise<RenderMeta | null> {
  const path = join(root, `${stem}.meta.json`);
  try {
    const bytes = await readProjectCacheFileAsync(root, path, Number.MAX_SAFE_INTEGER);
    const meta: unknown = bytes ? JSON.parse(bytes.toString("utf8")) : null;
    return meta && typeof meta === "object" ? meta : null;
  } catch {
    return null;
  }
}

export async function directoryRenderFacts(
  root: string,
  name: string,
  knownMeta?: RenderMeta | null,
): Promise<RenderDirectoryStats | null> {
  const path = join(root, name);
  if (!isLinkFreeWithinProject(root, path)) return null;
  const meta = knownMeta === undefined ? await readRenderMeta(root, name) : knownMeta;
  try {
    if (!lstatSync(path).isDirectory()) return null;
    const explicit = meta?.kind === "directory" && meta.outputName === name;
    const scanned = explicit ? null : readRenderDirectoryStats(path);
    if (!explicit && !scanned?.frameCount) return null;
    if (
      typeof meta?.frameCount === "number" &&
      Number.isSafeInteger(meta.frameCount) &&
      meta.frameCount >= 0 &&
      typeof meta.size === "number" &&
      Number.isSafeInteger(meta.size) &&
      meta.size >= 0
    )
      return {
        frameCount: meta.frameCount,
        size: meta.size,
        audioSidecar: meta.audioSidecar === true,
      };
    return scanned ?? readRenderDirectoryStats(path);
  } catch {
    return null;
  }
}

export type RenderListingRow = {
  id: string;
  filename: string;
  path: string;
  root: string;
  size: number;
  createdAt: number;
  status: "complete" | "failed";
  durationMs?: number;
  audioLoweredDb?: number;
} & ({ kind?: undefined } | { kind: "directory"; frameCount: number; audioSidecar: boolean });

export async function readRenderHistory(root: string): Promise<RenderListingRow[]> {
  const rows = await Promise.all(
    readdirSync(root, { withFileTypes: true }).map((entry) => readHistoryEntry(root, entry)),
  );
  return rows.filter((row) => row !== null);
}

async function readHistoryEntry(root: string, entry: Dirent): Promise<RenderListingRow | null> {
  if (!isHistoryCandidate(entry)) return null;
  const directory = entry.isDirectory();
  const path = resolveWithinProject(root, entry.name);
  if (!path || !isLinkFreeWithinProject(root, path)) return null;
  const id = directory ? entry.name : entry.name.replace(RENDER_FILE_PATTERN, "");
  const meta = await readRenderMeta(root, id);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  const base = {
    id,
    filename: entry.name,
    path,
    root,
    createdAt: stat.mtimeMs,
    status: "complete" as const,
    ...historyMetadata(meta),
  };
  if (!directory) return { ...base, size: stat.size };
  const facts = await directoryRenderFacts(root, entry.name, meta);
  return facts ? { ...base, kind: "directory", ...facts } : null;
}

function isHistoryCandidate(entry: Dirent): boolean {
  if (entry.name.startsWith(".")) return false;
  return entry.isDirectory() || (entry.isFile() && RENDER_FILE_PATTERN.test(entry.name));
}

function historyMetadata(meta: RenderMeta | null) {
  return {
    durationMs:
      typeof meta?.durationMs === "number" && meta.durationMs ? meta.durationMs : undefined,
    ...(typeof meta?.audioLoweredDb === "number" ? { audioLoweredDb: meta.audioLoweredDb } : {}),
  };
}
