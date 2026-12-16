import "./lib/windows-exe-search.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const MIN_CLI_VERSION = "0.10.43";

const PLUGIN_MANIFESTS = [
  "plugin.json",
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  ".cursor-plugin/plugin.json",
  "gemini-extension.json",
];

const ENV_VERSION_KEYS = [
  "HYPERFRAMES_PLUGIN_VERSION",
  "HYPERFRAMES_SKILL_PKG_VERSION",
  "HYPERFRAMES_STANDALONE_CLI_VERSION",
];

const STABLE_SEMVER_RE = /(?:^|[\sv])((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?=$|\s)/;

export function parseStableRelease(raw) {
  if (typeof raw !== "string" || raw.length > 256) return undefined;
  const match = STABLE_SEMVER_RE.exec(raw.trim());
  if (!match) return undefined;
  const parts = match[1].split(".").map(Number);
  return parts.every(Number.isSafeInteger) ? match[1] : undefined;
}

function compareRelease(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function clampToMinimum(version) {
  if (!version) return MIN_CLI_VERSION;
  return compareRelease(version, MIN_CLI_VERSION) >= 0 ? version : MIN_CLI_VERSION;
}

function realOrResolved(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function isOutside(from, to) {
  const rel = relative(from, to);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

// Mirrors plugin-cli.mjs: ignore manifests in dot folders (.agents, .claude) or inside cwd.
function isPluginBundle(pluginRoot, workDir) {
  const bundle = realOrResolved(pluginRoot);
  const work = realOrResolved(workDir);
  if (basename(bundle).startsWith(".") || !isOutside(bundle, work)) return false;
  if (isOutside(work, bundle)) return true;
  return relative(work, bundle)
    .split(sep)
    .some((segment) => segment.startsWith("."));
}

function readJsonVersion(file, expectedName) {
  if (!existsSync(file)) return undefined;
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (data?.name !== expectedName) return undefined;
    return parseStableRelease(data.version);
  } catch {
    return undefined;
  }
}

function versionFromEnv(env) {
  for (const key of ENV_VERSION_KEYS) {
    const found = parseStableRelease(env?.[key]);
    if (found) return found;
  }
  return undefined;
}

function versionFromBundle(base, cwd) {
  if (!base) return undefined;
  let dir = resolve(base);
  for (let depth = 0; depth < 5; depth++) {
    if (isPluginBundle(dir, cwd)) {
      for (const rel of PLUGIN_MANIFESTS) {
        const found = readJsonVersion(join(dir, rel), "hyperframes");
        if (found) return found;
      }
    }
    const repoCli = readJsonVersion(join(dir, "packages", "cli", "package.json"), "@hyperframes/cli");
    if (repoCli) return repoCli;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function versionFromBinary(env, platform) {
  const opts = { encoding: "utf8", timeout: 3000, windowsHide: true, env };
  const result =
    platform === "win32"
      ? spawnSync("cmd.exe", ["/d", "/s", "/c", "hyperframes --version"], opts)
      : spawnSync("hyperframes", ["--version"], opts);
  if (result.error || result.status !== 0) return undefined;
  return parseStableRelease(result.stdout);
}

export function resolveCliSpecifier({
  base,
  cwd = process.cwd(),
  env = process.env,
  platform = process.platform,
  probe,
} = {}) {
  const detected =
    versionFromEnv(env) ??
    versionFromBundle(base, cwd) ??
    (probe ? parseStableRelease(probe()) : versionFromBinary(env, platform));
  return `hyperframes@${clampToMinimum(detected)}`;
}

export function cliScripts(options = {}) {
  const spec = resolveCliSpecifier(options);
  return Object.fromEntries(["preview", "check", "render"].map((cmd) => [cmd, `npx --yes ${spec} ${cmd}`]));
}
