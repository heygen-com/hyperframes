// Every cache path in every package goes through core's hyperframesCacheDir, which honours the cache folder setting
// and refuses a folder another account can write. Comments may name the default path; code that builds it may not.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(import.meta.dirname, "..");
const OWNER = "packages/core/src/cacheDir.ts";
const BUILT = /["'`]\.cache["'`]\s*,\s*["'`]hyperframes["'`]|["'`][^"'`\n]*\.cache\/hyperframes/;
const COMMENT = /^\s*(\/\/|\*|\/\*)/;

export const isShippedSource = (path) =>
  /\.(m?[jt]sx?)$/.test(path) && !/\.test[.-]|__tests__/.test(path);

export const buildsCachePath = (source) =>
  BUILT.test(
    source
      .split("\n")
      .filter((line) => !COMMENT.test(line))
      .join("\n"),
  );

export function checkCacheDirPaths(root = ROOT) {
  return readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .flatMap((entry) => {
      const sourceRoot = join(root, "packages", entry.name, "src");
      let files;
      try {
        files = readdirSync(sourceRoot, { recursive: true, withFileTypes: true });
      } catch {
        return []; // a package without src
      }
      return files
        .filter((file) => file.isFile())
        .map((file) => relative(root, join(file.parentPath, file.name)).split(sep).join("/"))
        .filter((path) => isShippedSource(path.slice(path.indexOf("/src/") + 1)))
        .filter((path) => path !== OWNER && buildsCachePath(readFileSync(join(root, path), "utf8")))
        .sort();
    });
}

// The repo root may be given, for tests.
function main(root = process.argv[2] ?? ROOT) {
  const built = checkCacheDirPaths(root);
  if (built.length > 0) {
    console.error("Cache paths built outside hyperframesCacheDir (use it from @hyperframes/core):");
    built.forEach((path) => console.error(`- ${path}`));
    process.exitCode = 1;
    return;
  }
  console.log("Cache paths verified: every package goes through hyperframesCacheDir.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
