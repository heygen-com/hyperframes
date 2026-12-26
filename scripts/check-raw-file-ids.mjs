// A file's identity is compared through core's fileId/compareFiles, which read the exact 64-bit id: Windows ids pass
// 2^53, so a number `ino` rounds and two files read as one. Files listed below predate it and may not add more.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(import.meta.dirname, "..");
const OWNER = "packages/core/src/fileId.ts";
const LISTED = join(import.meta.dirname, "raw-file-ids.json");
const RAW = /\.ino\b|[{,]\s*ino\s*[,}:=]/g;
// A comment starts a line or follows a space, unlike the "/*" of a glob or the "//" of a url.
const COMMENTS = /(^|\s)(?:\/\*[\s\S]*?\*\/|\/\/.*$)/gm;

export const isShippedSource = (path) =>
  /\.([cm]?[jt]sx?)$/.test(path) && !/\.test[.-]|__tests__/.test(path) && !path.endsWith(".d.ts");

export const rawFileIdUses = (source) => source.replace(COMMENTS, "$1").match(RAW)?.length ?? 0;

function packageSources(root, name) {
  const src = join(root, "packages", name, "src");
  if (!existsSync(src)) return [];
  return readdirSync(src, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile())
    .map((file) => relative(root, join(file.parentPath, file.name)).split(sep).join("/"));
}

export function countRawFileIds(root = ROOT) {
  const paths = readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => packageSources(root, entry.name))
    .filter((path) => path !== OWNER && isShippedSource(path));
  const counts = {};
  for (const path of paths) {
    const uses = rawFileIdUses(readFileSync(join(root, path), "utf8"));
    if (uses > 0) counts[path] = uses;
  }
  return counts;
}

export function overListed(counts, listed) {
  return Object.entries(counts)
    .filter(([path, uses]) => uses > (listed[path] ?? 0))
    .map(([path, uses]) => `${path}: ${uses} (listed ${listed[path] ?? 0})`)
    .sort();
}

// The repo root may be given, for tests.
function main(root = process.argv[2] ?? ROOT) {
  const listed = JSON.parse(readFileSync(LISTED, "utf8"));
  const over = overListed(countRawFileIds(root), listed);
  if (over.length > 0) {
    console.error(
      "File ids read outside the shared helper (compare them with fileId/compareFiles from @hyperframes/core/file-id):",
    );
    over.forEach((line) => console.error(`- ${line}`));
    process.exitCode = 1;
    return;
  }
  console.log("File ids verified: no new raw ino comparisons.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
