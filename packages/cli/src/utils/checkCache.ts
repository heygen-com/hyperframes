import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isAtomicTempPath } from "@hyperframes/core/atomic-file";
import { CACHE_DIR_NAME as PROXY_CACHE_DIR_NAME } from "@hyperframes/studio-server/proxy-transcoder";
import type { CheckOptions, CheckReport } from "./checkTypes.js";
import { readRecordTail, writeRecord } from "./projectRecords.js";

const PROJECT_STATE_DIR = ".hyperframes";
// What the CLI itself writes under .hyperframes; anything else there (a script the page loads) is project input.
const TOOL_OWNED = new Set([
  "artifacts",
  "cache",
  "history-id",
  "media-codec-cache.json",
  "video-state.json",
  "video-state.json.bak",
  "video-state-lock",
  "project.lock",
]);

function isToolOwned(name: string): boolean {
  const published = isAtomicTempPath(name) ? name.slice(0, name.lastIndexOf(".hf")) : name;
  return TOOL_OWNED.has(published) || published.startsWith("video-state.json.invalid-");
}
// Bigger files (video, audio) are not read: size, mtime and ctime (which a tool cannot restore) stand for them.
const HASH_CONTENT_UP_TO = 2 * 1024 * 1024;
// Environment that changes what a check loads or how long it waits, so it is part of the key.
const VERDICT_ENV = /^(HYPERFRAMES?|PRODUCER|HF)_/;

class Uncacheable extends Error {}

const CACHE_RECORD = "cache/check.json";
const CACHE_RECORD_MAX_BYTES = 16 * 1024 * 1024;

/** The browser binary a check would launch, by path and file identity; undefined when none is installed. */
export async function browserIdentity(): Promise<string | undefined> {
  const { findBrowser } = await import("../browser/manager.js");
  const found = await findBrowser();
  if (!found) return undefined;
  try {
    const fd = openSync(found.executablePath, "r");
    try {
      const { size, mtimeMs, ctimeMs, ino } = fstatSync(fd);
      return `${found.executablePath}:${size}:${mtimeMs}:${ctimeMs}:${ino}`;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function fileFingerprint(path: string): string {
  const fd = openSync(path, "r");
  try {
    const stat = fstatSync(fd);
    if (stat.isDirectory()) throw new Uncacheable(`${path} is a linked directory`);
    return stat.size <= HASH_CONTENT_UP_TO
      ? createHash("sha256").update(readFileSync(fd)).digest("hex")
      : `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
  } finally {
    closeSync(fd);
  }
}

function hashTree(dir: string, prefix: string, hash: ReturnType<typeof createHash>): void {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : 1,
  );
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === PROXY_CACHE_DIR_NAME) continue;
    if (prefix === `${PROJECT_STATE_DIR}/` && isToolOwned(entry.name)) continue;
    if (entry.name === "node_modules")
      throw new Uncacheable("node_modules can hold code the page runs");
    const path = join(dir, entry.name);
    const name = `${prefix}${entry.name}`;
    if (entry.isDirectory()) hashTree(path, `${name}/`, hash);
    else hash.update(`${name}\0${fileFingerprint(path)}\0`);
  }
}

/** Everything that can change a check verdict: the project files, the CLI build and the options. */
export function checkCacheKey(
  projectDir: string,
  options: CheckOptions,
  version: string,
  browser: string | undefined,
  entryFile?: string,
): string | undefined {
  if (browser === undefined) return undefined; // no installed browser: the check would download one
  const hash = createHash("sha256").update(`${version}\0${browser}\0`);
  if (entryFile) hash.update(entryFile + "\0");
  const { cache: _cache, ...verdictOptions } = options;
  const env = Object.entries(process.env)
    .filter(([name]) => VERDICT_ENV.test(name))
    .sort();
  hash.update(`${JSON.stringify([verdictOptions, env])}\0`);
  try {
    hashTree(projectDir, "", hash);
  } catch {
    return undefined; // an unreadable or linked tree is not cached; the check itself says what is wrong
  }
  return hash.digest("hex");
}

/** A budgeted run is partial, and these options need artifacts a replayed report cannot recreate. */
export function checkCacheable(options: CheckOptions): boolean {
  return (
    options.cache !== false &&
    !options.budget &&
    !options.snapshots &&
    !options.findingFrames &&
    !options.inspect
  );
}

export function readCachedPass(projectDir: string, key: string): CheckReport | undefined {
  try {
    const record = readRecordTail(projectDir, CACHE_RECORD, CACHE_RECORD_MAX_BYTES);
    if (!record?.whole) return undefined;
    const stored = JSON.parse(record.text);
    if (stored.key !== key || !stored.report?.ok) return undefined;
    return { ...stored.report, cached: { at: stored.at } };
  } catch {
    return undefined;
  }
}

/** Only a clean pass that ran the browser is stored when it can be (else the next run re-checks); a failure re-runs. */
export function storePass(projectDir: string, key: string, report: CheckReport): void {
  if (!report.ok || report.browserSkipped) return;
  const { saved: _saved, ...clean } = report as CheckReport & { saved?: unknown };
  writeRecord(
    projectDir,
    CACHE_RECORD,
    JSON.stringify({ key, at: new Date().toISOString(), report: clean }),
  );
}
