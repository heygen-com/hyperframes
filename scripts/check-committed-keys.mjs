import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readTrackedPaths } from "./check-tracked-artifacts.mjs";

const KEY_SHAPES = [
  /sk_V2_[A-Za-z0-9]+_[A-Za-z0-9]{8,}_[A-Za-z0-9]{24,}/g,
  /\bhg_[A-Za-z0-9]{24,}/g,
];
const KEY_PREFIXES = [Buffer.from("sk_V2_"), Buffer.from("hg_")];
const MAX_SCANNED_BYTES = 4 * 1024 * 1024;

function looksRandom(value) {
  const tail = value.slice(value.lastIndexOf("_") + 1);
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((re) => re.test(tail)).length;
  return classes >= 2 && new Set(tail).size >= tail.length / 3;
}

export function findKeyShapedValues(text) {
  const found = [];
  for (const shape of KEY_SHAPES) {
    for (const match of text.matchAll(shape)) {
      if (looksRandom(match[0])) found.push(match.index);
    }
  }
  return found;
}

export function lineOf(text, index) {
  return text.slice(0, index).split("\n").length;
}

/** Lists staged added/copied/modified/renamed paths so pre-commit scans only what the commit touches. */
export function readStagedPaths(cwd = process.cwd()) {
  const out = execFileSync("git", ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return out.split("\0").filter(Boolean);
}

/** Prefilters staged index blobs containing either key prefix so unchanged or clean blobs are skipped. */
function readStagedCandidatePaths(cwd = process.cwd(), stagedPaths = readStagedPaths(cwd)) {
  if (stagedPaths.length === 0) return [];
  const args = ["grep", "--cached", "-I", "-l", "-z", "-F", "-e", "sk_V2_", "-e", "hg_"];
  if (stagedPaths.length <= 50) args.push("--", ...stagedPaths);
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || (result.status !== 0 && result.status !== 1)) {
    return stagedPaths;
  }
  const matched = result.stdout.split("\0").filter(Boolean);
  if (stagedPaths.length <= 50) return matched;
  const stagedSet = new Set(stagedPaths);
  return matched.filter((path) => stagedSet.has(path));
}

/** Uses git grep as a fast prefilter for tracked non-binary files containing either key prefix. */
export function readCandidatePaths(cwd = process.cwd()) {
  const result = spawnSync("git", ["grep", "-I", "-l", "-z", "-F", "-e", "sk_V2_", "-e", "hg_"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || (result.status !== 0 && result.status !== 1)) {
    return readTrackedPaths(cwd);
  }
  return result.stdout.split("\0").filter(Boolean);
}

function readBoundedFile(full) {
  let fd;
  try {
    fd = openSync(full, "r");
    const size = fstatSync(fd).size;
    if (size === 0 || size > MAX_SCANNED_BYTES) return null;
    return readFileSync(fd);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readStagedBlob(cwd, path) {
  const sizeResult = spawnSync("git", ["cat-file", "-s", `:${path}`], {
    cwd,
    encoding: "utf8",
  });
  if (sizeResult.error || sizeResult.status !== 0) return null;
  const size = Number.parseInt(sizeResult.stdout.trim(), 10);
  if (!Number.isFinite(size) || size <= 0 || size > MAX_SCANNED_BYTES) return null;
  const blobResult = spawnSync("git", ["cat-file", "blob", `:${path}`], {
    cwd,
    maxBuffer: MAX_SCANNED_BYTES + 1024,
  });
  if (blobResult.error || blobResult.status !== 0) return null;
  return blobResult.stdout;
}

function scanBuffers(paths, readBuffer) {
  const hits = [];
  for (const path of paths) {
    const buffer = readBuffer(path);
    if (!buffer || !KEY_PREFIXES.some((prefix) => buffer.includes(prefix)) || buffer.includes(0)) {
      continue;
    }
    const text = buffer.toString("utf8");
    for (const index of findKeyShapedValues(text)) hits.push(`${path}:${lineOf(text, index)}`);
  }
  return hits.sort();
}

export function checkCommittedKeys(cwd = process.cwd(), paths = readCandidatePaths(cwd)) {
  return scanBuffers(paths, (path) => readBoundedFile(resolve(cwd, path)));
}

/** Scans the exact staged index blobs rather than working-tree files. */
export function checkStagedKeys(cwd = process.cwd(), paths = readStagedCandidatePaths(cwd)) {
  return scanBuffers(paths, (path) => readStagedBlob(cwd, path));
}

function main(argv = process.argv.slice(2)) {
  const staged = argv.includes("--staged");
  const explicit = argv.filter((arg) => arg !== "--staged");
  const hits = staged
    ? checkStagedKeys(process.cwd(), explicit.length > 0 ? explicit : undefined)
    : checkCommittedKeys(process.cwd(), explicit.length > 0 ? explicit : readCandidatePaths());
  if (hits.length === 0) {
    console.log("Committed key check passed.");
    return;
  }
  console.error("Values shaped like a live HeyGen API key are tracked by Git:");
  for (const hit of hits) console.error(`- ${hit}`);
  console.error('Build test keys at runtime from obvious filler, such as "x".repeat(32).');
  process.exitCode = 1;
}

const entryPath = process.argv[1] ? resolve(process.argv[1]) : null;
if (entryPath === fileURLToPath(import.meta.url)) main();
