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
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const sourceRoot = join(root, "packages", entry.name, "src");
      let paths;
      try {
        paths = readdirSync(sourceRoot, { recursive: true });
      } catch {
        return []; // a package without src
      }
      return paths
        .filter(isShippedSource)
        .map((path) => relative(root, join(sourceRoot, path)).split(sep).join("/"))
        .filter((path) => path !== OWNER && buildsCachePath(readFileSync(join(root, path), "utf8")))
        .sort();
    });
}

function main() {
  const built = checkCacheDirPaths();
  if (built.length > 0) {
    console.error("Cache paths built outside hyperframesCacheDir (use it from @hyperframes/core):");
    built.forEach((path) => console.error(`- ${path}`));
    process.exitCode = 1;
    return;
  }
  console.log("Cache paths verified: every package goes through hyperframesCacheDir.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
