import { terminalLines, terminalText } from "@hyperframes/core";
// fallow-ignore-file complexity
import { defineCommand } from "../utils/defineCommand.js";
import { execFileSync, type ExecFileSyncOptions } from "node:child_process";
import * as fs from "node:fs";
import { existsSync } from "node:fs";
import { platform } from "node:os";
import { dirname, join } from "node:path";
import { resolveExtractCacheDir } from "@hyperframes/engine";
import {
  findTrustedExecutable,
  getSkippedX86Binary,
  skippedFfBinaryPath,
} from "@hyperframes/parsers/ff-binaries";
import type { Example } from "./_examples.js";
import { CONFIG_PATH } from "../telemetry/config.js";
import { withFileLock } from "../media-use/lib/config-lock.mjs";
import { normalizeErrorMessage } from "../utils/errorMessage.js";
import { c } from "../ui/colors.js";
import { parseToolVersion, runEnvironmentChecks } from "../browser/preflight.js";
import { KOKORO_MODULES, KOKORO_PIP, MUSICGEN_MODULES, MUSICGEN_PIP } from "../audio/providers.js";
import { hasPythonModules, describeRejectedPythonOverride } from "../tts/python.js";
import { VERSION } from "../version.js";
import { getUpdateMeta, withMeta } from "../utils/updateCheck.js";
import {
  installChannelLabel,
  runningInstall,
  updateCommandFor,
} from "../utils/installerDetection.js";
import {
  OPTIONAL_PACKAGES,
  installedOptionalPackageVersion,
  type OptionalPackage,
} from "../utils/optionalPackages.js";
import {
  getSystemMeta,
  getShmSizeMb,
  getFreeDiskMb,
  getAvailableMemoryMb,
} from "../telemetry/system.js";

export const examples: Example[] = [
  ["Check system dependencies", "hyperframes doctor"],
  ["Output as JSON for CI / agents", "hyperframes doctor --json"],
];

interface Check {
  name: string;
  run: () => CheckResult | Promise<CheckResult>;
  optional?: boolean;
}

interface CheckResult {
  ok: boolean;
  detail: string;
  hint?: string;
}

export { parseToolVersion };

export const TESTED_FFMPEG_VERSION = "8.1.2";

export function ffmpegDoctorDetail(detail: string): string {
  return new RegExp(`^ffmpeg n?${TESTED_FFMPEG_VERSION.replaceAll(".", "\\.")}(?![.\\d])`).test(
    detail,
  )
    ? `${detail} (tested build)`
    : `${detail}; loudness numbers are only comparable on ${TESTED_FFMPEG_VERSION}`;
}

const DOCKER_INSTALL_HINT = "https://docs.docker.com/get-docker/";

type RunFile = (file: string, args: string[], options: ExecFileSyncOptions) => string | Buffer;

const findDocker = (): string | undefined => findTrustedExecutable("docker");

function dockerInsideProject(cwd = process.cwd()): string | undefined {
  const names = process.platform === "win32" ? ["docker.exe", "docker.cmd"] : ["docker"];
  return names.map((name) => join(cwd, "node_modules", ".bin", name)).find(existsSync);
}

function dockerNotFound(): CheckResult {
  const skipped = dockerInsideProject();
  return {
    ok: false,
    detail: "Not found",
    hint: skipped
      ? `Skipped ${skipped}: the CLI only runs helper programs from folders outside the project. ${DOCKER_INSTALL_HINT}`
      : DOCKER_INSTALL_HINT,
  };
}

export function checkDocker(find = findDocker, run: RunFile = execFileSync): CheckResult {
  const docker = find();
  if (!docker) return dockerNotFound();
  try {
    const version = run(docker, ["--version"], { encoding: "utf-8", timeout: 5000 });
    return { ok: true, detail: version.toString().trim() };
  } catch {
    return dockerNotFound();
  }
}

export function checkDockerRunning(find = findDocker, run: RunFile = execFileSync): CheckResult {
  try {
    const docker = find();
    if (!docker) throw new Error("docker not found");
    run(docker, ["info"], { stdio: "pipe", timeout: 5000 });
    return { ok: true, detail: "Running" };
  } catch {
    return {
      ok: false,
      detail: "Not running",
      hint: "Start Docker Desktop or run: sudo systemctl start docker",
    };
  }
}

export function checkVersion(): CheckResult {
  const meta = getUpdateMeta();
  if (meta.updateAvailable && meta.latestVersion) {
    return {
      ok: false,
      detail: `${VERSION} \u2192 ${meta.latestVersion} available`,
      hint: `Run: ${updateCommandFor(runningInstall(), meta.latestVersion)}`,
    };
  }
  if (!meta.latestVersion) return { ok: true, detail: `${VERSION} (not checked yet)` };
  return { ok: true, detail: `${VERSION} (latest)` };
}

/** Which binary is running and from where: a global install per manager, project-local, npx or a plugin. */
export function checkInstall(): CheckResult {
  const install = runningInstall();
  const where = install.path ?? "entry path unknown";
  return { ok: true, detail: `${installChannelLabel(install.channel)} \u00B7 ${where}` };
}

function checkNode(): CheckResult {
  return { ok: true, detail: `${process.version} (${process.platform} ${process.arch})` };
}

// ── Hardware & Environment Checks ──────────────────────────────────────────

function checkCPU(): CheckResult {
  const sys = getSystemMeta();
  const model = sys.cpu_model ?? "Unknown";
  const speedStr = sys.cpu_speed ? ` @ ${sys.cpu_speed}MHz` : "";
  return { ok: true, detail: `${sys.cpu_count} cores \u00B7 ${model}${speedStr}` };
}

function checkMemory(): CheckResult {
  const sys = getSystemMeta();
  const availMb = getAvailableMemoryMb();
  const totalGb = (sys.memory_total_mb / 1024).toFixed(1);
  const availGb = (availMb / 1024).toFixed(1);

  if (availMb < 2048) {
    return {
      ok: false,
      detail: `${totalGb} GB total \u00B7 ${availGb} GB available`,
      hint: "Low memory — renders may fail. Close other apps or increase RAM.",
    };
  }
  return { ok: true, detail: `${totalGb} GB total \u00B7 ${availGb} GB available` };
}

function checkShm(): CheckResult {
  const shmMb = getShmSizeMb();
  if (shmMb === null) {
    return { ok: true, detail: "N/A (non-Linux)" };
  }
  // Docker default is 64MB which causes Chrome crashes
  if (shmMb < 256) {
    return {
      ok: false,
      detail: `${shmMb} MB`,
      hint: "Chrome needs \u2265256 MB. Use: docker run --shm-size=512m",
    };
  }
  return { ok: true, detail: `${shmMb} MB` };
}

function checkDisk(): CheckResult {
  const freeMb = getFreeDiskMb(".");
  if (freeMb === null) {
    return { ok: true, detail: "Unable to check" };
  }
  const freeGb = (freeMb / 1024).toFixed(1);
  if (freeMb < 1024) {
    return {
      ok: false,
      detail: `${freeGb} GB free`,
      hint: "Low disk space — renders produce large temp files.",
    };
  }
  return { ok: true, detail: `${freeGb} GB free` };
}

/**
 * Report the effective extracted-frame cache directory. Long renders can
 * accumulate multi-GB of extracted video frames here; on Windows the OS
 * `%TEMP%` default lives on C:, so users with output on a data drive but the
 * OS on a small SSD have hit disk-exhaustion mid-render (field signal
 * `ts=1784219488` · CLI 0.7.58 · 15GB/8-core). Surfacing the effective path
 * + free space at that path lets `hyperframes doctor` catch the mismatch
 * before the render, and reminds users the relocation knob exists.
 *
 * `statfsSync` requires the path to exist. When the configured cache dir has
 * not been created yet, walk up to the nearest existing ancestor and report
 * the free space there (which is the same filesystem in practice — free space
 * is per-mount, not per-directory).
 */
export function checkFramesCache(
  env: Record<string, string | undefined> = process.env,
  freeDiskMb: (path: string) => number | null = getFreeDiskMb,
  fileExists: (path: string) => boolean = existsSync,
): CheckResult {
  const resolution = resolveExtractCacheDir(env, { readOnly: true });
  if (resolution.disabled) {
    return {
      ok: true,
      detail: `Disabled (${resolution.rawValue}) — frames extract into per-render workDir`,
    };
  }
  const dir = resolution.dir;
  const probePath = firstExistingAncestor(dir, fileExists) ?? dir;
  const freeMb = freeDiskMb(probePath);
  if (freeMb === null) {
    return {
      ok: true,
      detail: `${dir} (free space unknown; ${sourceLabel(resolution.source)})`,
    };
  }
  const freeGb = (freeMb / 1024).toFixed(1);
  const suffix = `${freeGb} GB free at ${probePath} · ${sourceLabel(resolution.source)}`;
  if (freeMb < 2048) {
    return {
      ok: false,
      detail: `${dir} · ${suffix}`,
      hint:
        "Low free space at the extract cache location — long renders can exhaust the drive. " +
        "Relocate via HYPERFRAMES_EXTRACT_CACHE_DIR=<path> or `hyperframes render --frames-cache-dir <path>`.",
    };
  }
  return { ok: true, detail: `${dir} · ${suffix}` };
}

function firstExistingAncestor(path: string, fileExists: (p: string) => boolean): string | null {
  let current = path;
  for (let i = 0; i < 64; i += 1) {
    if (fileExists(current)) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

function sourceLabel(source: "env" | "default"): string {
  return source === "env" ? "HYPERFRAMES_EXTRACT_CACHE_DIR" : "default";
}

function commandExists(command: string): boolean {
  return findTrustedExecutable(command) !== undefined;
}

/**
 * Puppeteer's managed Chrome download delegates ZIP extraction to `unzip` on
 * macOS and Linux. Windows has built-in tar/PowerShell extraction paths, so it
 * does not need this Unix dependency.
 */
export function checkArchiveExtractor(
  hostPlatform = platform(),
  exists: (command: string) => boolean = commandExists,
): CheckResult {
  if (hostPlatform === "win32") {
    return { ok: true, detail: "Built into Windows" };
  }
  if (exists("unzip")) {
    return { ok: true, detail: "unzip" };
  }
  return {
    ok: false,
    detail: "Not found",
    hint: "Install unzip so HyperFrames can extract its managed Chrome download.",
  };
}

/** A lock left by a hyperframes process that stopped mid-write blocks settings writes until a person removes it. */
export function checkSettingsLock(lockPath = `${CONFIG_PATH}.lock`): CheckResult {
  if (!existsSync(lockPath)) return { ok: true, detail: "Not locked" };
  try {
    withFileLock(lockPath, fs, () => undefined);
    return { ok: true, detail: "Not locked" };
  } catch (error) {
    return { ok: false, detail: "Locked", hint: normalizeErrorMessage(error) };
  }
}

function checkEnvironment(): CheckResult {
  const sys = getSystemMeta();
  const parts: string[] = [];
  if (sys.is_docker) parts.push("Docker");
  if (sys.is_wsl) parts.push("WSL");
  if (sys.is_ci) parts.push(`CI (${sys.ci_name ?? "detected"})`);
  if (!sys.is_tty) parts.push("non-TTY");

  if (parts.length === 0) {
    return { ok: true, detail: "Native terminal" };
  }
  return { ok: true, detail: parts.join(" \u00B7 ") };
}

export async function checkWhisper(): Promise<CheckResult> {
  const { findWhisper, getInstallInstructions, whisperAutoInstallMethod } =
    await import("../whisper/manager.js");
  const result = findWhisper();
  if (result) {
    return { ok: true, detail: result.executablePath };
  }
  const autoInstall = whisperAutoInstallMethod();
  if (autoInstall === "brew") {
    return {
      ok: true,
      detail: "Not installed yet (installs via Homebrew on first transcription)",
    };
  }
  if (autoInstall === "build") {
    return {
      ok: true,
      detail: "Not installed yet (auto-builds whisper.cpp on first transcription)",
    };
  }
  return {
    ok: false,
    detail: "Not found (optional \u2014 needed for transcription)",
    hint: getInstallInstructions(),
  };
}

function notInstalledDetail(base: string): string {
  const overrideRejection = describeRejectedPythonOverride();
  return overrideRejection ? `${base}. ${overrideRejection}` : base;
}

function checkLocalVoice(): CheckResult {
  if (hasPythonModules(KOKORO_MODULES)) return { ok: true, detail: "Kokoro deps installed" };
  return {
    ok: false,
    detail: notInstalledDetail("Not installed (optional \u2014 local voice fallback)"),
    hint: KOKORO_PIP,
  };
}

function checkLocalMusic(): CheckResult {
  if (hasPythonModules(MUSICGEN_MODULES)) return { ok: true, detail: "MusicGen deps installed" };
  return {
    ok: false,
    detail: notInstalledDetail("Not installed (optional \u2014 local music fallback)"),
    hint: MUSICGEN_PIP,
  };
}

/** Not a failure when missing: the package installs itself the first time a feature needs it. */
export function checkOptionalPackage(
  name: OptionalPackage,
  cacheDir?: string,
  cliUrl?: string,
): CheckResult {
  const version = installedOptionalPackageVersion(name, cacheDir, cliUrl);
  return {
    ok: true,
    detail: version ? `${version} installed` : "Not installed (installs on first use)",
  };
}

export interface CheckOutcome {
  name: string;
  ok: boolean;
  detail: string;
  hint?: string;
  /** Present (true) on a check only some features need: its failure is a warning, not a failure. */
  optional?: true;
}

function isWarning(o: CheckOutcome): boolean {
  return !o.ok && o.optional === true;
}

function requiredOk(outcomes: CheckOutcome[]): boolean {
  return outcomes.every((o) => o.ok || o.optional === true);
}

/**
 * Replace the user's home directory path with the literal string `$HOME` so
 * JSON output pasted into bug reports or agent contexts doesn't leak usernames.
 * Safe no-op when HOME/USERPROFILE is unset.
 */
export function redactHome(s: string): string {
  const home = process.env["HOME"] || process.env["USERPROFILE"];
  if (!home) return s;
  return s.split(home).join("$HOME");
}

function redactOutcome(o: CheckOutcome): CheckOutcome {
  return {
    name: o.name,
    ok: o.ok,
    detail: redactHome(o.detail),
    ...(o.hint ? { hint: redactHome(o.hint) } : {}),
    ...(o.optional ? { optional: true } : {}),
  };
}

/**
 * Build the JSON report payload from raw check outcomes. Pure function so the
 * output schema can be locked down with a snapshot test — any future refactor
 * that renames fields, drops `hint`, or reorders `checks[]` will fail that
 * test before it reaches users or agents parsing the output.
 *
 * @param options.redact - when true, replaces HOME paths in `detail`/`hint`
 *   with the literal `$HOME`. Default off so tests can assert on raw values;
 *   the CLI turns it on for `--json` output.
 */
export function buildDoctorReport(
  outcomes: CheckOutcome[],
  options: { redact?: boolean; renderToolsReady?: boolean } = {},
) {
  const checks = options.redact ? outcomes.map(redactOutcome) : outcomes;
  const ok = requiredOk(checks);
  return withMeta({
    ok,
    renderReady: ok && options.renderToolsReady === true,
    warnings: checks.filter(isWarning).map((o) => o.name),
    platform: process.platform,
    arch: process.arch,
    checks,
  });
}

const FF_BINARY_OF_CHECK: Record<string, "ffmpeg" | "ffprobe"> = {
  FFmpeg: "ffmpeg",
  FFprobe: "ffprobe",
};

function skippedCopyLines(outcome: CheckOutcome): string[] {
  const binary = FF_BINARY_OF_CHECK[outcome.name];
  if (!binary || outcome.ok) return [];
  const project = skippedFfBinaryPath(binary);
  const x86 = getSkippedX86Binary(binary);
  return [
    ...(project ? [`Skipped (not a trusted folder): "${project}"`] : []),
    ...(x86 ? [`Ignored (x86_64 only): "${x86}"`] : []),
  ];
}

export function printDoctorOutcomes(outcomes: CheckOutcome[]): void {
  const allOk = requiredOk(outcomes);
  const warnings = outcomes.filter(isWarning);
  console.log();
  console.log(c.bold("hyperframes doctor"));
  console.log();

  for (const outcome of outcomes) {
    const warning = isWarning(outcome);
    const icon = outcome.ok ? c.success("\u2713") : warning ? c.warn("!") : c.error("\u2717");
    const name = terminalText(outcome.name).padEnd(16);
    const detail = terminalLines(outcome.detail);
    console.log(
      `  ${icon} ${c.bold(name)} ${outcome.ok ? c.dim(detail) : warning ? c.warn(detail) : c.error(detail)}`,
    );
    if (!outcome.ok && outcome.hint) {
      console.log(`  ${" ".repeat(19)}${c.accent(terminalLines(outcome.hint))}`);
    }
    for (const skipped of skippedCopyLines(outcome)) {
      console.log(`  ${" ".repeat(19)}${c.dim(terminalText(skipped))}`);
    }
  }

  console.log();
  if (allOk && warnings.length === 0) {
    console.log(`  ${c.success("\u25C7")}  ${c.success("All checks passed")}`);
  } else if (allOk) {
    const n = warnings.length;
    console.log(
      `  ${c.success("\u25C7")}  ${c.success("Required checks passed")} ${c.warn(`\u2014 ${n} optional ${n === 1 ? "check" : "checks"} not met, see hints above`)}`,
    );
  } else {
    console.log(`  ${c.warn("\u25C7")}  ${c.warn("Some checks failed \u2014 see hints above")}`);
  }
  console.log();
}

export default defineCommand({
  meta: { name: "doctor", description: "Check system dependencies and environment" },
  args: {
    json: { type: "boolean", description: "Output as JSON", default: false },
  },
  async run({ args }) {
    const environment = await runEnvironmentChecks({ includeBrowser: true });
    const checks: Check[] = [
      { name: "Version", run: checkVersion, optional: true },
      { name: "CLI binary", run: checkInstall },
      { name: "Node.js", run: checkNode },
      { name: "CPU", run: checkCPU },
      { name: "Memory", run: checkMemory },
      { name: "Disk", run: checkDisk },
      { name: "Frames cache", run: () => checkFramesCache() },
      { name: "Archive extractor", run: checkArchiveExtractor },
      { name: "Settings lock", run: () => checkSettingsLock() },
    ];

    // /dev/shm is only relevant on Linux (especially Docker)
    if (platform() === "linux") {
      checks.push({ name: "/dev/shm", run: checkShm });
    }

    checks.push({ name: "Environment", run: checkEnvironment });
    checks.push({ name: "whisper-cpp", run: checkWhisper, optional: true });
    checks.push({ name: "TTS (Kokoro)", run: checkLocalVoice, optional: true });
    checks.push({ name: "BGM (MusicGen)", run: checkLocalMusic, optional: true });
    for (const name of Object.keys(OPTIONAL_PACKAGES) as OptionalPackage[]) {
      checks.push({ name, run: () => checkOptionalPackage(name), optional: true });
    }

    const outcomes: CheckOutcome[] = [];
    for (const check of checks) {
      const result = await check.run();
      outcomes.push({
        name: check.name,
        ok: result.ok,
        detail: result.detail,
        ...(result.hint ? { hint: result.hint } : {}),
        ...(check.optional ? { optional: true } : {}),
      });
    }
    for (const result of environment.outcomes) {
      outcomes.push({
        name: result.name,
        ok: result.ok,
        detail:
          result.name === "FFmpeg" && result.ok ? ffmpegDoctorDetail(result.detail) : result.detail,
        ...(result.hint ? { hint: result.hint } : {}),
      });
    }
    for (const check of [
      { name: "Docker", run: () => checkDocker() },
      { name: "Docker running", run: () => checkDockerRunning() },
    ]) {
      const result = await check.run();
      outcomes.push({
        name: check.name,
        ok: result.ok,
        detail: result.detail,
        ...(result.hint ? { hint: result.hint } : {}),
        optional: true,
      });
    }
    if (args.json) {
      const report = buildDoctorReport(outcomes, {
        redact: true,
        renderToolsReady: environment.renderToolsReady,
      });
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    printDoctorOutcomes(outcomes);
  },
});
