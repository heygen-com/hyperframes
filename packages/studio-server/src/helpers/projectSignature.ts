import {
  readRenderOutputsOrNone,
  readRenderOutputsOrNoneAsync,
  isRenderOutput,
} from "./renderOutputs.js";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, type Stats } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { isAtomicTempPath } from "@hyperframes/core/atomic-file";
import { isProjectIgnoredDir } from "@hyperframes/core/project-folders";
import type { ResolvedProject, StudioApiAdapter } from "../types.js";

const SIGNATURE_TEXT_EXTENSIONS = new Set([
  ".cjs",
  ".css",
  ".html",
  ".js",
  ".json",
  ".jsx",
  ".mjs",
  ".svg",
  ".ts",
  ".tsx",
]);
const MAX_SIGNATURE_TEXT_BYTES = 2_000_000;
export const STUDIO_SIGNATURE_MANIFEST_PATHS = [
  ".hyperframes/studio-manual-edits.json",
  ".hyperframes/studio-motion.json",
] as const;

/**
 * Whether a write at `changedPath` can change `createProjectSignature(projectDir)`.
 *
 * Owned here because it is the exact complement of what the walk below collects,
 * and a second copy of that reasoning drifts the moment either set changes. A
 * watcher that invalidates on everything is not merely wasteful: `.thumbnails/`
 * is written by the thumbnail route on every capture, and each capture reads the
 * preview, so an unfiltered watcher discards the memo on roughly every request of
 * the one workload the memo exists for.
 *
 * The watcher shares `isProjectIgnoredDir` but drops all of `.hyperframes/`; the two
 * manifest files read from inside it are let through first so motion-state saves invalidate.
 *
 * Every segment is tested, not just the parents, so a directory event on an
 * excluded dir itself (`unlinkDir .thumbnails`) is filtered too. The cost is that
 * a *file* literally named `dist` at the project root reads as excluded; the walk
 * would collect it, so it is a false negative, and no real project has one.
 */
export function affectsProjectSignature(projectDir: string, changedPath: string): boolean {
  return (
    affectsProjectSignatureByName(projectDir, changedPath) &&
    !isRenderOutput(projectDir, changedPath, readRenderOutputsOrNone(projectDir))
  );
}

export function affectsProjectSignatureByName(projectDir: string, changedPath: string): boolean {
  const relativePath = relative(resolve(projectDir), resolve(changedPath));
  if (
    relativePath === "" ||
    relativePath.startsWith("..") ||
    isAbsolute(relativePath) ||
    isAtomicTempPath(relativePath)
  ) {
    return false;
  }
  const segments = relativePath.split(sep);
  if (STUDIO_SIGNATURE_MANIFEST_PATHS.includes(segments.join("/") as never)) return true;
  return !segments.some(isProjectIgnoredDir);
}

interface ProjectSignatureFile {
  file: string;
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  textContentEligible: boolean;
}

interface ProjectSignatureCacheEntry {
  fingerprint: string;
  signature: string;
}

const projectSignatureCache = new Map<string, ProjectSignatureCacheEntry>();
const MAX_SIGNATURE_CACHE_ENTRIES = 512;
const COARSEST_FILE_TIME_TICK_MS = 2000;

function rememberProjectSignature(key: string, entry: ProjectSignatureCacheEntry): void {
  projectSignatureCache.delete(key);
  if (projectSignatureCache.size >= MAX_SIGNATURE_CACHE_ENTRIES) {
    const oldest = projectSignatureCache.keys().next().value;
    if (oldest !== undefined) projectSignatureCache.delete(oldest);
  }
  projectSignatureCache.set(key, entry);
}

const dirPrefixOf = (dir: string) => (dir.endsWith(sep) ? dir : dir + sep);

function isPathWithinPrefix(parentDir: string, parentPrefix: string, childPath: string): boolean {
  return childPath === parentDir || childPath.startsWith(parentPrefix);
}

function isTextContentEligible(file: string, size: number): boolean {
  return (
    SIGNATURE_TEXT_EXTENSIONS.has(extname(file).toLowerCase()) && size <= MAX_SIGNATURE_TEXT_BYTES
  );
}

const isSkippedEntry = (entry: string) => isProjectIgnoredDir(entry) || isAtomicTempPath(entry);

function signatureEntryStat(
  projectDir: string,
  projectPrefix: string,
  entry: string,
  file: string,
  outputs: readonly string[],
): Stats | null {
  if (isSkippedEntry(entry) || !isPathWithinPrefix(projectDir, projectPrefix, file)) return null;
  if (outputs.length > 0 && isRenderOutput(projectDir, file, outputs)) return null;
  try {
    const stat = lstatSync(file);
    return stat.isSymbolicLink() ? null : stat;
  } catch {
    return null;
  }
}

function signatureFileOf(file: string, stat: Stats): ProjectSignatureFile {
  return {
    file,
    dev: stat.dev,
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    textContentEligible: isTextContentEligible(file, stat.size),
  };
}

type OnSignatureFile = (entry: ProjectSignatureFile) => void;

function walkProjectDir(
  projectDir: string,
  projectPrefix: string,
  dir: string,
  onFile: OnSignatureFile,
  outputs: readonly string[],
): void {
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return;
  }

  for (const entry of entries) {
    const file = resolve(dir, entry);
    const stat = signatureEntryStat(projectDir, projectPrefix, entry, file, outputs);
    if (!stat) continue;
    if (stat.isDirectory()) {
      walkProjectDir(projectDir, projectPrefix, file, onFile, outputs);
    } else if (stat.isFile()) {
      onFile(signatureFileOf(file, stat));
    }
  }
}

function walkManifestFiles(
  projectDir: string,
  projectPrefix: string,
  onFile: OnSignatureFile,
): void {
  for (const manifestPath of STUDIO_SIGNATURE_MANIFEST_PATHS) {
    const file = resolve(projectDir, manifestPath);
    if (!isPathWithinPrefix(projectDir, projectPrefix, file)) continue;
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(file);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    onFile(signatureFileOf(file, stat));
  }
}

async function walkManifestFilesAsync(
  projectDir: string,
  projectPrefix: string,
  onFile: OnSignatureFile,
): Promise<void> {
  const candidates = STUDIO_SIGNATURE_MANIFEST_PATHS.map((manifestPath) =>
    resolve(projectDir, manifestPath),
  ).filter((file) => isPathWithinPrefix(projectDir, projectPrefix, file));
  const stats = await Promise.all(
    candidates.map((file) =>
      lstat(file)
        .then((stat) => (stat.isSymbolicLink() || !stat.isFile() ? null : stat))
        .catch(() => null),
    ),
  );
  for (const [i, stat] of stats.entries()) {
    if (stat) onFile(signatureFileOf(candidates[i]!, stat));
  }
}

async function signatureEntryStatAsync(
  projectDir: string,
  projectPrefix: string,
  entry: string,
  file: string,
  outputs: readonly string[],
  throwUnlessAbsent = false,
): Promise<Stats | null> {
  if (isSkippedEntry(entry) || !isPathWithinPrefix(projectDir, projectPrefix, file)) return null;
  if (outputs.length > 0 && isRenderOutput(projectDir, file, outputs)) return null;
  try {
    const stat = await lstat(file);
    return stat.isSymbolicLink() ? null : stat;
  } catch (error) {
    if (throwUnlessAbsent && !isAbsent(error)) throw error;
    return null;
  }
}

const isAbsent = (error: unknown) =>
  ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

const STAT_BATCH = 64;

async function collectStatBatch(
  projectDir: string,
  projectPrefix: string,
  paths: readonly string[],
  stats: readonly (Stats | null)[],
  onFile: OnSignatureFile,
  outputs: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  for (const [i, stat] of stats.entries()) {
    if (signal?.aborted) return;
    if (!stat) continue;
    if (stat.isDirectory()) {
      await walkProjectDirAsync(projectDir, projectPrefix, paths[i]!, onFile, outputs, signal);
    } else if (stat.isFile()) {
      onFile(signatureFileOf(paths[i]!, stat));
    }
  }
}

async function walkProjectDirAsync(
  projectDir: string,
  projectPrefix: string,
  dir: string,
  onFile: OnSignatureFile,
  outputs: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  let entries: string[];
  try {
    entries = (await readdir(dir)).sort();
  } catch {
    return;
  }
  for (let at = 0; at < entries.length && !signal?.aborted; at += STAT_BATCH) {
    const batch = entries.slice(at, at + STAT_BATCH);
    const paths = batch.map((entry) => resolve(dir, entry));
    const stats = await Promise.all(
      batch.map((entry, i) =>
        signatureEntryStatAsync(projectDir, projectPrefix, entry, paths[i]!, outputs),
      ),
    );
    await collectStatBatch(projectDir, projectPrefix, paths, stats, onFile, outputs, signal);
  }
}

function walkProject(normalizedProjectDir: string, onFile: OnSignatureFile): void {
  const prefix = dirPrefixOf(normalizedProjectDir);
  const outputs = readRenderOutputsOrNone(normalizedProjectDir);
  walkProjectDir(normalizedProjectDir, prefix, normalizedProjectDir, onFile, outputs);
  walkManifestFiles(normalizedProjectDir, prefix, onFile);
}

async function walkProjectAsync(
  normalizedProjectDir: string,
  onFile: OnSignatureFile,
  signal?: AbortSignal,
): Promise<void> {
  const prefix = dirPrefixOf(normalizedProjectDir);
  const outputs = await readRenderOutputsOrNoneAsync(normalizedProjectDir);
  if (signal?.aborted) return;
  await walkProjectDirAsync(
    normalizedProjectDir,
    prefix,
    normalizedProjectDir,
    onFile,
    outputs,
    signal,
  );
  if (signal?.aborted) return;
  await walkManifestFilesAsync(normalizedProjectDir, prefix, onFile);
}

export type ListedProjectFile = Pick<Stats, "dev" | "ino" | "size" | "mtimeMs" | "ctimeMs"> & {
  path: string;
};

const listedOf = (projectDir: string, entry: ProjectSignatureFile): ListedProjectFile => ({
  path: entry.file
    .slice(projectDir.length + (projectDir.endsWith(sep) ? 0 : 1))
    .split(sep)
    .join("/"),
  dev: entry.dev,
  ino: entry.ino,
  size: entry.size,
  mtimeMs: entry.mtimeMs,
  ctimeMs: entry.ctimeMs,
});

/** The files a project is made of (the signature's set: source plus Studio's two manifests), paths with `/`. */
export async function listProjectFilesAsync(projectDir: string): Promise<ListedProjectFile[]> {
  const normalizedProjectDir = resolve(projectDir);
  const listed: ListedProjectFile[] = [];
  await walkProjectAsync(normalizedProjectDir, (entry) =>
    listed.push(listedOf(normalizedProjectDir, entry)),
  );
  return listed;
}

/** listProjectFilesAsync for these project-relative paths alone, by its rules: a folder lists every file under it. */
export async function listProjectFilesAtAsync(
  projectDir: string,
  paths: Iterable<string>,
): Promise<ListedProjectFile[]> {
  const normalizedProjectDir = resolve(projectDir);
  const prefix = dirPrefixOf(normalizedProjectDir);
  const outputs = await readRenderOutputsOrNoneAsync(normalizedProjectDir);
  const listed = new Map<string, ListedProjectFile>();
  const onFile: OnSignatureFile = (entry) =>
    listed.set(entry.file, listedOf(normalizedProjectDir, entry));
  const manifests = new Set<string>(STUDIO_SIGNATURE_MANIFEST_PATHS);
  const named = [...new Set(paths)];
  const walkable = named.filter((path) => !manifests.has(path));
  if (walkable.length < named.length)
    await walkManifestFilesAsync(normalizedProjectDir, prefix, onFile);
  for (let at = 0; at < walkable.length; at += STAT_BATCH) {
    const batch = walkable.slice(at, at + STAT_BATCH);
    const files = batch.map((path) => resolve(normalizedProjectDir, path));
    const stats = await Promise.all(
      batch.map(async (path, i) =>
        (await walkedTo(normalizedProjectDir, prefix, path, outputs))
          ? signatureEntryStatAsync(
              normalizedProjectDir,
              prefix,
              basename(path),
              files[i]!,
              outputs,
              true,
            )
          : null,
      ),
    );
    await collectStatBatch(normalizedProjectDir, prefix, files, stats, onFile, outputs);
  }
  return [...listed.values()];
}

/** Whether the whole walk would reach `path`'s folder: every folder above it is one it descends into. */
async function walkedTo(
  projectDir: string,
  projectPrefix: string,
  path: string,
  outputs: readonly string[],
): Promise<boolean> {
  const segments = path.split("/").slice(0, -1);
  for (let depth = 1; depth <= segments.length; depth++) {
    const folder = resolve(projectDir, segments.slice(0, depth).join("/"));
    const stat = await signatureEntryStatAsync(
      projectDir,
      projectPrefix,
      segments[depth - 1]!,
      folder,
      outputs,
      true,
    );
    if (!stat?.isDirectory()) return false;
  }
  return true;
}

/**
 * Resolve the project signature through the adapter's cached path when the host
 * provides one (the CLI invalidates its cache from the file watcher), falling
 * back to a direct computation.
 */
export async function resolveProjectSignature(
  adapter: StudioApiAdapter,
  projectDir: string,
): Promise<string> {
  return (
    (await adapter.getProjectSignature?.(projectDir)) ?? createProjectSignatureAsync(projectDir)
  );
}

/** The shared route opening: resolve the project (null → caller 404s) with its signature. */
export async function resolveProjectAndSignature(
  adapter: StudioApiAdapter,
  projectId: string,
): Promise<{ project: ResolvedProject; signature: string } | null> {
  const project = await adapter.resolveProject(projectId);
  if (!project) return null;
  return { project, signature: await resolveProjectSignature(adapter, project.dir) };
}

class SignatureFold {
  private readonly fingerprintHash = createHash("sha256");
  private readonly prefix: string;
  readonly hash = createHash("sha256");
  readonly texts: Array<{ entry: ProjectSignatureFile; rel: string }> = [];
  private newest = 0;

  constructor(
    readonly dir: string,
    private readonly excluding: ReadonlySet<string>,
    private readonly signedAt: number,
  ) {
    this.prefix = dirPrefixOf(dir);
  }

  readonly add = (entry: ProjectSignatureFile): void => {
    const rel = entry.file.startsWith(this.prefix)
      ? entry.file.slice(this.prefix.length)
      : relative(this.dir, entry.file);
    if (this.excluding.size && this.excluding.has(sep === "/" ? rel : rel.split(sep).join("/")))
      return;
    this.fingerprintHash.update(
      `${rel}\0${entry.size}\0${entry.mtimeMs}\0${entry.ctimeMs}\0${entry.textContentEligible ? "text\0" : "binary\0"}`,
    );
    this.newest = Math.max(this.newest, entry.mtimeMs, entry.ctimeMs);
    if (entry.textContentEligible) this.texts.push({ entry, rel });
    else hashSignatureEntry(this.hash, rel, entry, null);
  };

  private get cacheKey(): string {
    return this.excluding.size
      ? `${this.dir}\0${createHash("sha256")
          .update([...this.excluding].sort().join("\0"))
          .digest("hex")}`
      : this.dir;
  }

  private fingerprint?: string;

  cached(): string | undefined {
    this.fingerprint = this.fingerprintHash.digest("hex").slice(0, 24);
    const key = this.cacheKey;
    const cached = projectSignatureCache.get(key);
    if (cached?.fingerprint !== this.fingerprint) return undefined;
    rememberProjectSignature(key, cached);
    return cached.signature;
  }

  finish(): string {
    const signature = this.hash.digest("hex").slice(0, 24);
    if (this.newest < this.signedAt - COARSEST_FILE_TIME_TICK_MS && this.fingerprint) {
      rememberProjectSignature(this.cacheKey, { fingerprint: this.fingerprint, signature });
    }
    return signature;
  }
}

function hashSignatureEntry(
  hash: ReturnType<typeof createHash>,
  rel: string,
  entry: ProjectSignatureFile,
  content: Buffer | null,
): void {
  if (content === null) {
    hash.update(`${rel}\0${entry.size}\0${entry.mtimeMs}\0`);
    return;
  }
  hash.update(`${rel}\0${entry.size}\0`);
  hash.update(content);
  hash.update("\0");
}

/**
 * Creates a stable preview cache-busting signature for project source plus Studio manifests.
 * `excluding` (project-relative paths) leaves those files out.
 */
export function createProjectSignature(
  projectDir: string,
  excluding: ReadonlySet<string> = new Set(),
): string {
  const fold = new SignatureFold(resolve(projectDir), excluding, Date.now());
  walkProject(fold.dir, fold.add);
  const cached = fold.cached();
  if (cached !== undefined) return cached;
  for (const { entry, rel } of fold.texts) {
    let content: Buffer | null = null;
    try {
      content = readFileSync(entry.file);
    } catch {
      content = null;
    }
    hashSignatureEntry(fold.hash, rel, entry, content);
  }
  return fold.finish();
}

const SIGNATURE_READ_BATCH = 32;

/** `createProjectSignature` without blocking the event loop: the same signature, with the walk and reads awaited. */
export async function createProjectSignatureAsync(
  projectDir: string,
  excluding: ReadonlySet<string> = new Set(),
  signal?: AbortSignal,
): Promise<string> {
  const fold = new SignatureFold(resolve(projectDir), excluding, Date.now());
  await walkProjectAsync(fold.dir, fold.add, signal);
  if (signal?.aborted) return "";
  const cached = fold.cached();
  if (cached !== undefined) return cached;
  for (let at = 0; at < fold.texts.length; at += SIGNATURE_READ_BATCH) {
    if (signal?.aborted) return "";
    const batch = fold.texts.slice(at, at + SIGNATURE_READ_BATCH);
    const contents = await Promise.all(
      batch.map(({ entry }) =>
        readFile(entry.file, signal ? { signal } : undefined).catch(() => null),
      ),
    );
    for (const [i, { entry, rel }] of batch.entries())
      hashSignatureEntry(fold.hash, rel, entry, contents[i]!);
  }
  return signal?.aborted ? "" : fold.finish();
}
