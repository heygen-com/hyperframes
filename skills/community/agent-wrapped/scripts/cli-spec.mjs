import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const PLUGIN_MANIFESTS = [
  "plugin.json",
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  ".cursor-plugin/plugin.json",
  "gemini-extension.json",
];

const ENV_VERSION_KEYS = [
  "HYPERFRAMES_CLI_VERSION",
  "HYPERFRAMES_PLUGIN_VERSION",
  "HYPERFRAMES_SKILL_PKG_VERSION",
  "HYPERFRAMES_STANDALONE_CLI_VERSION",
];

const SEMVER_RE =
  /(?:^|[\sv])((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?=$|\s)/;

export function parseExactRelease(raw) {
  if (typeof raw !== "string" || raw.length > 256) return undefined;
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) return undefined;
  const version = match[1];
  if (version === "0.0.0-dev") return undefined;
  if (match[2]?.split(".").some((id) => /^0\d+$/.test(id))) return undefined;
  return version;
}

function readJsonVersion(file, expectedName) {
  if (!existsSync(file)) return undefined;
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (data?.name !== expectedName) return undefined;
    return parseExactRelease(data.version);
  } catch {
    return undefined;
  }
}

function versionFromEnv(env) {
  for (const key of ENV_VERSION_KEYS) {
    const found = parseExactRelease(env?.[key]);
    if (found) return found;
  }
  return undefined;
}

function versionFromBundle(base) {
  if (!base) return undefined;
  let dir = resolve(base);
  for (let depth = 0; depth < 5; depth++) {
    for (const rel of PLUGIN_MANIFESTS) {
      const found = readJsonVersion(join(dir, rel), "hyperframes");
      if (found) return found;
    }
    const repoCli = readJsonVersion(join(dir, "packages", "cli", "package.json"), "@hyperframes/cli");
    if (repoCli) return repoCli;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function safeProbeEnv(env, platform) {
  const next = { ...env };
  if (platform === "win32") {
    next.NoDefaultCurrentDirectoryInExePath ??= "1";
  } else if (typeof next.PATH === "string") {
    const absolute = next.PATH.split(":").filter((entry) => entry.startsWith("/"));
    if (absolute.length > 0) next.PATH = absolute.join(":");
    else delete next.PATH;
  }
  return next;
}

function versionFromBinary(env, platform) {
  const opts = { encoding: "utf8", timeout: 3000, windowsHide: true, env: safeProbeEnv(env, platform) };
  const result =
    platform === "win32"
      ? spawnSync("cmd.exe", ["/d", "/s", "/c", "hyperframes --version"], opts)
      : spawnSync("hyperframes", ["--version"], opts);
  if (result.error || result.status !== 0) return undefined;
  return parseExactRelease(result.stdout);
}

export function resolveCliSpecifier({
  base,
  env = process.env,
  platform = process.platform,
  probe,
} = {}) {
  const version =
    versionFromEnv(env) ??
    versionFromBundle(base) ??
    (probe ? parseExactRelease(probe()) : versionFromBinary(env, platform));
  return version ? `hyperframes@${version}` : "hyperframes";
}

export function cliScripts(options = {}) {
  const spec = resolveCliSpecifier(options);
  return Object.fromEntries(["preview", "check", "render"].map((cmd) => [cmd, `npx --yes ${spec} ${cmd}`]));
}
