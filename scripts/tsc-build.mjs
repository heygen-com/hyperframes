import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function shouldSkipDts(env = process.env) {
  return env.HF_SKIP_DTS === "1";
}

export function tscBuildArgs(argv, env = process.env) {
  let declarationOnly = false;
  const passthrough = [];
  for (const arg of argv) {
    if (arg === "--declaration-only") {
      declarationOnly = true;
    } else {
      passthrough.push(arg);
    }
  }
  if (!shouldSkipDts(env)) return passthrough;
  if (declarationOnly) return null;
  return [...passthrough, "--noCheck", "--declaration", "false", "--declarationMap", "false"];
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = tscBuildArgs(process.argv.slice(2));
  if (args !== null) {
    const tscBin = createRequire(import.meta.url).resolve("typescript/bin/tsc");
    execFileSync(process.execPath, [tscBin, ...args], { stdio: "inherit" });
  }
}
