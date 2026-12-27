import { existsSync } from "node:fs";
import { platform } from "node:os";
import { win32 } from "node:path";
import { buildChromeLaunchEnv } from "@hyperframes/core/chrome-env";
import { REFUSED_CHROME_ADVICE } from "@hyperframes/engine/chrome-startup";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import {
  ensureBrowser,
  findRenderBrowser,
  isLinuxArm,
  managedChromeVersion,
  type BrowserResult,
} from "./manager.js";
import { describeBrowserInstall, type BrowserInstallFacts } from "./installFacts.js";
import {
  FFMPEG_PATH_ENV,
  FFPROBE_PATH_ENV,
  FIRST_LAUNCH_TIMEOUT_MS,
  getFFmpegInstallHint,
} from "./ffmpeg.js";
import {
  chromeDepsInstallCommand,
  detectLinuxDistro,
  distroLabel,
  fontInstallCommand,
  parseLddMissingLibs,
} from "./linuxDeps.js";
import { getFreeDiskMb } from "../telemetry/system.js";
import { runCancellableProcess } from "../utils/cancellableProcess.js";
import { normalizeErrorMessage } from "../utils/errorMessage.js";
import { windowsFileVersionMajor } from "../utils/windowsFileVersion.js";

export type EnvironmentCheckLevel = "ok" | "warn" | "error";

export interface EnvironmentCheckOutcome {
  name: string;
  ok: boolean;
  detail: string;
  level: EnvironmentCheckLevel;
  title?: string;
  code?: string;
  hint?: string;
  path?: string;
  /** Major version parsed from the tool's own `-version`/`--version` output, when available. */
  versionMajor?: number;
}

export interface EnvironmentCheckResult {
  outcomes: EnvironmentCheckOutcome[];
  renderToolsReady: boolean;
  ffmpegPath?: string;
  ffprobePath?: string;
  browser?: BrowserResult;
  browserInstall?: BrowserInstallFacts;
  ffmpegVersionMajor?: number;
  browserVersionMajor?: number;
}

export interface EnvironmentCheckOptions {
  projectDir?: string;
  diskPaths?: string[];
  browserPath?: string;
  includeBrowser?: boolean;
  includeDisk?: boolean;
  includeWindowsUnc?: boolean;
  signal?: AbortSignal;
}

export function parseToolVersion(raw: string): string {
  const m = raw.match(/(ffmpeg|ffprobe)\s+version\s+(n?\d[\d.\-\w]*)/i);
  return m ? `${m[1]} ${m[2]}` : raw.trim();
}

/** First `X.Y`-shaped number in a version banner, allowing the "n" of release-branch ffmpeg builds (n8.0.1). */
export function extractMajorVersion(raw: string): number | undefined {
  const m = raw.match(/\bn?(\d+)\.\d+/);
  return m?.[1] ? Number(m[1]) : undefined;
}

function configuredMissingDetail(envName: string): string | undefined {
  const configured = process.env[envName]?.trim();
  if (!configured || existsSync(configured)) return undefined;
  return `Configured path does not exist: ${envName}="${configured}"`;
}

type ToolVersionResult =
  | { ok: true; detail: string; majorVersion?: number }
  | { ok: false; detail: string };

// fallow-ignore-next-line complexity
async function readToolVersion(
  binaryPath: string,
  signal?: AbortSignal,
): Promise<ToolVersionResult> {
  try {
    const output = (
      await runCancellableProcess(binaryPath, ["-version"], {
        signal,
        timeoutMs: FIRST_LAUNCH_TIMEOUT_MS,
      })
    ).stdout;
    const raw = output.split("\n")[0] ?? "";
    const version = parseToolVersion(raw);
    return {
      ok: true,
      detail: version ? `${version} at ${binaryPath}` : binaryPath,
      majorVersion: extractMajorVersion(raw),
    };
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    const field = (name: string) =>
      typeof error === "object" && error !== null && name in error
        ? (error as Record<string, unknown>)[name]
        : undefined;
    const status = field("status");
    const code = field("code");
    const killedBy = field("signal");
    const exitDetail =
      typeof status === "number"
        ? ` (exit code ${status})`
        : typeof code === "string"
          ? ` (${code})`
          : typeof killedBy === "string"
            ? ` (signal ${killedBy})`
            : "";
    return {
      ok: false,
      detail: `Failed to run "${binaryPath}" -version${exitDetail}.`,
    };
  }
}

async function checkFFmpeg(signal?: AbortSignal): Promise<EnvironmentCheckOutcome> {
  const missingConfigured = configuredMissingDetail(FFMPEG_PATH_ENV);
  if (missingConfigured) {
    return {
      name: "FFmpeg",
      ok: false,
      level: "error",
      title: "FFmpeg not found",
      code: "ffmpeg_not_found",
      detail: missingConfigured,
      hint: getFFmpegInstallHint(),
    };
  }

  const path = findFfBinary("ffmpeg", { configuredMustExist: true });
  if (path) {
    const version = await readToolVersion(path, signal);
    if (!version.ok) {
      return {
        name: "FFmpeg",
        ok: false,
        level: "error",
        title: "FFmpeg cannot start",
        detail: version.detail,
        hint:
          process.platform === "win32"
            ? "Install a working 64-bit FFmpeg build with all required runtime DLLs."
            : getFFmpegInstallHint(),
        path,
      };
    }
    return {
      name: "FFmpeg",
      ok: true,
      level: "ok",
      detail: version.detail,
      path,
      versionMajor: version.majorVersion,
    };
  }

  return {
    name: "FFmpeg",
    ok: false,
    level: "error",
    title: "FFmpeg not found",
    code: "ffmpeg_not_found",
    // Second sentence dropped: "the render cannot proceed" is already said by
    // the error this accompanies, and in Studio by the disabled Export button.
    detail: "FFmpeg is required to encode video.",
    hint: getFFmpegInstallHint(),
  };
}

async function checkFFprobe(
  signal?: AbortSignal,
): Promise<EnvironmentCheckOutcome & { versionOk?: boolean }> {
  const missingConfigured = configuredMissingDetail(FFPROBE_PATH_ENV);
  if (missingConfigured) {
    return {
      name: "FFprobe",
      ok: false,
      level: "error",
      title: "FFprobe not found",
      code: "ffprobe_not_found",
      detail: missingConfigured,
      hint: getFFmpegInstallHint(),
    };
  }

  const path = findFfBinary("ffprobe", { configuredMustExist: true });
  if (path) {
    const version = await readToolVersion(path, signal);
    return {
      name: "FFprobe",
      ok: true,
      level: "ok",
      detail: version.detail,
      path,
      versionOk: version.ok,
    };
  }

  return {
    name: "FFprobe",
    ok: false,
    level: "error",
    title: "FFprobe not found",
    code: "ffprobe_not_found",
    detail:
      "FFprobe is required to probe media assets. It ships with FFmpeg but was not found on PATH.",
    hint: getFFmpegInstallHint(),
  };
}

/**
 * A Chrome binary can exist on disk yet be unlaunchable because its system
 * shared libraries (libnss3, libatk, ...) aren't installed — the dominant WSL
 * first-render failure. When that's the case, downgrade the "found" outcome to
 * a render-blocking error carrying the exact per-distro install command, so the
 * user hits it in `doctor`/pre-flight instead of a cryptic
 * `Failed to launch the browser process` mid-render. No-op off Linux and when
 * `ldd` can't run (probe inconclusive).
 */
// fallow-ignore-next-line complexity
async function chromeSharedLibOutcome(
  executablePath: string,
  found: EnvironmentCheckOutcome,
  signal?: AbortSignal,
): Promise<EnvironmentCheckOutcome> {
  if (process.platform !== "linux") return found;
  let probe;
  if (!existsSync(executablePath)) {
    probe = { ok: true, missing: [], probeUnavailable: true };
  } else {
    try {
      const result = await runCancellableProcess("ldd", [executablePath], {
        signal,
        timeoutMs: 5000,
      });
      probe = parseLddMissingLibs(result.stdout);
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted();
      const stdout =
        typeof error === "object" && error !== null && "stdout" in error
          ? String(error.stdout ?? "")
          : "";
      const killed =
        typeof error === "object" && error !== null && "killed" in error && error.killed === true;
      probe =
        stdout && !killed
          ? parseLddMissingLibs(stdout)
          : { ok: true, missing: [], probeUnavailable: true };
    }
  }
  if (probe.probeUnavailable || probe.ok) return found;

  const distro = detectLinuxDistro();
  return {
    name: "Chrome",
    ok: false,
    level: "error",
    title: "Chrome cannot launch (missing system libraries)",
    detail: `Chrome at ${executablePath} is missing shared libraries on ${distroLabel(distro)}: ${probe.missing.join(", ")}`,
    hint: chromeDepsInstallCommand(distro.family),
    path: executablePath,
  };
}

/** Chromium draws no text at all, web fonts included, when fontconfig lists zero fonts. */
async function checkFonts(signal?: AbortSignal): Promise<EnvironmentCheckOutcome | undefined> {
  if (process.platform !== "linux") return undefined;
  let stdout: string;
  try {
    ({ stdout } = await runCancellableProcess("fc-list", [":", "file"], {
      signal,
      timeoutMs: 5000,
      maxBufferBytes: 16 * 1024 * 1024,
    }));
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    const timedOut = (error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
    return {
      name: "Fonts",
      ok: true,
      level: "warn",
      detail: timedOut
        ? "Counting the fonts Chrome can use with fc-list timed out."
        : "Could not run fc-list to count the fonts Chrome can use.",
      hint: "If rendered text comes out blank, install a font package.",
    };
  }
  const count = stdout.split("\n").filter((line) => line.trim()).length;
  if (count > 0) return { name: "Fonts", ok: true, level: "ok", detail: `${count} fonts` };
  return {
    name: "Fonts",
    ok: false,
    level: "error",
    title: "No fonts installed",
    code: "fonts_missing",
    detail: "fontconfig lists no fonts, so Chrome would render every frame without text.",
    hint: fontInstallCommand(detectLinuxDistro().family),
  };
}

function chromeLaunchFailureDetails(error: unknown): string {
  if (typeof error !== "object" || error === null) return "";
  const status = "status" in error ? error.status : undefined;
  const signal = "signal" in error ? error.signal : undefined;
  const code = "code" in error ? error.code : undefined;
  return [
    typeof status === "number" ? `exit code ${status}` : "",
    typeof signal === "string" ? `signal ${signal}` : "",
    typeof code === "string" ? code : "",
  ]
    .filter(Boolean)
    .join(", ");
}

async function chromeLaunchOutcome(
  executablePath: string,
  found: EnvironmentCheckOutcome,
  signal?: AbortSignal,
): Promise<EnvironmentCheckOutcome> {
  const libraries = await chromeSharedLibOutcome(executablePath, found, signal);
  if (!libraries.ok) return libraries;
  if (process.platform === "win32") {
    const refusal = await windowsRefusal(executablePath, signal);
    if (refusal)
      return cannotStart(
        executablePath,
        `Windows refused to start the browser at ${executablePath} (spawn ${refusal}).`,
        REFUSED_CHROME_ADVICE,
      );
    return { ...found, versionMajor: await windowsFileVersionMajor(executablePath) };
  }
  try {
    const { stdout } = await runCancellableProcess(executablePath, ["--version"], {
      env: buildChromeLaunchEnv(),
      signal,
      timeoutMs: FIRST_LAUNCH_TIMEOUT_MS,
      maxBufferBytes: 64 * 1024,
    });
    return { ...found, versionMajor: extractMajorVersion(stdout) };
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    const details = chromeLaunchFailureDetails(error);
    return cannotStart(
      executablePath,
      `Failed to run "${executablePath}" --version${details ? ` (${details})` : ""}.`,
      CHOOSE_CHROME,
    );
  }
}

const CHOOSE_CHROME =
  "Select a working Chrome/Chromium binary for this OS and architecture with " +
  "HYPERFRAMES_BROWSER_PATH, or reinstall with: npx hyperframes browser ensure --force";

function cannotStart(path: string, detail: string, hint: string): EnvironmentCheckOutcome {
  return {
    name: "Chrome",
    ok: false,
    level: "error",
    title: "Chrome cannot start",
    detail,
    hint,
    path,
  };
}

const REFUSED_STARTS = ["EPERM", "EACCES", "UNKNOWN"];

/** An installed chrome.exe or msedge.exe is not asked: `--version` can open a window there. */
async function windowsRefusal(
  executablePath: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (win32.basename(executablePath).toLowerCase() !== "chrome-headless-shell.exe")
    return undefined;
  try {
    await runCancellableProcess(executablePath, ["--version"], {
      env: buildChromeLaunchEnv(),
      signal,
      timeoutMs: FIRST_LAUNCH_TIMEOUT_MS,
      maxBufferBytes: 64 * 1024,
    });
    return undefined;
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    const { code } = error as NodeJS.ErrnoException;
    return code !== undefined && REFUSED_STARTS.includes(code) ? code : undefined;
  }
}

async function checkExplicitChrome(
  browserPath: string,
  signal?: AbortSignal,
): Promise<EnvironmentCheckOutcome> {
  if (existsSync(browserPath)) {
    return chromeLaunchOutcome(
      browserPath,
      {
        name: "Chrome",
        ok: true,
        level: "ok",
        detail: `explicit: ${browserPath}`,
        path: browserPath,
      },
      signal,
    );
  }
  return {
    name: "Chrome",
    ok: false,
    level: "error",
    title: "Chrome not found",
    code: "chrome_not_found",
    detail: `Chrome binary not found at "${browserPath}".`,
    hint: "Run: npx hyperframes browser ensure",
  };
}

async function lookupRenderBrowser(
  signal?: AbortSignal,
): Promise<{ info?: BrowserResult; failure?: string }> {
  // A refusal (a missing configured path, a cache folder another account can
  // write, a failed download) is what this check reports, so it never throws
  // to the caller (notably `doctor`, documented to exit 0 when checks fail).
  try {
    const info = signal
      ? await ensureBrowser({ preferManagedChrome: true, signal })
      : await findRenderBrowser();
    return { info };
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    return { failure: normalizeErrorMessage(error) };
  }
}

async function checkChrome(
  browserPath?: string,
  signal?: AbortSignal,
): Promise<EnvironmentCheckOutcome> {
  if (browserPath) return checkExplicitChrome(browserPath, signal);
  const { info, failure } = await lookupRenderBrowser(signal);
  if (info) {
    return chromeLaunchOutcome(
      info.executablePath,
      {
        name: "Chrome",
        ok: true,
        level: "ok",
        detail: `${info.source}: ${info.executablePath}`,
        path: info.executablePath,
      },
      signal,
    );
  }
  if (failure === undefined) return renderDownloadsChrome();
  return {
    name: "Chrome",
    ok: false,
    level: "error",
    title: "Chrome not found",
    code: "chrome_not_found",
    detail: failure,
    ...(signal ? { hint: "Run: npx hyperframes browser ensure" } : {}),
  };
}

const renderDownloadsChrome = (): EnvironmentCheckOutcome => ({
  name: "Chrome",
  ok: true,
  level: "warn",
  detail: isLinuxArm()
    ? "Not installed yet: render installs system Chromium with apt-get first."
    : `Not downloaded yet: render downloads chrome-headless-shell ${managedChromeVersion()} first.`,
  hint: "Run: npx hyperframes browser ensure",
});

const refusalMessage = (refusal: EnvironmentCheckOutcome | undefined, fallback: string): string =>
  [[refusal?.title, refusal?.detail].filter(Boolean).join(": "), refusal?.hint]
    .filter(Boolean)
    .join(" ") || fallback;

/** Resolves the render browser the way `hyperframes render` does; a refusal carries the check's own message. */
export async function resolveRenderBrowser(signal?: AbortSignal): Promise<BrowserResult> {
  const { outcomes, browser } = await runEnvironmentChecks({ includeBrowser: true, signal });
  const fonts = outcomes.find((outcome) => outcome.name === "Fonts" && !outcome.ok);
  if (browser && !fonts) return browser;
  const refusal = fonts ?? outcomes.find((outcome) => outcome.name === "Chrome");
  throw new Error(
    refusalMessage(refusal, "Chrome Headless Shell could not be resolved for rendering."),
  );
}

export async function assertFontsInstalled(signal?: AbortSignal): Promise<void> {
  const fonts = await checkFonts(signal);
  if (fonts && !fonts.ok) throw new Error(refusalMessage(fonts, fonts.detail));
}

export function checkDisk(
  path = ".",
  freeDiskMb: (path: string) => number | null = getFreeDiskMb,
): EnvironmentCheckOutcome {
  const freeMb = freeDiskMb(path);
  if (freeMb === null) {
    return { name: "Disk", ok: true, level: "ok", detail: "Unable to check" };
  }
  const freeGb = (freeMb / 1024).toFixed(1);
  if (freeMb < 1024) {
    return {
      name: "Disk",
      ok: false,
      level: "error",
      title: "Low disk space",
      detail: `${freeGb} GB free at ${path}`,
      hint: "Renders produce large temp files. Free disk space before rendering.",
    };
  }
  return { name: "Disk", ok: true, level: "ok", detail: `${freeGb} GB free at ${path}` };
}

function checkWindowsUncPath(projectDir = process.cwd()): EnvironmentCheckOutcome | undefined {
  if (platform() !== "win32") return undefined;
  if (!projectDir.startsWith("\\\\")) return undefined;
  return {
    name: "Windows path",
    ok: true,
    level: "warn",
    detail: `UNC path: ${projectDir}`,
    hint: "Chrome may fail to launch from a network share. Use a local drive if render startup fails.",
  };
}

// fallow-ignore-next-line complexity
export async function runEnvironmentChecks(
  options: EnvironmentCheckOptions = {},
): Promise<EnvironmentCheckResult> {
  const outcomes: EnvironmentCheckOutcome[] = [];

  const ffmpeg = await checkFFmpeg(options.signal);
  outcomes.push(ffmpeg);

  const ffprobe = await checkFFprobe(options.signal);
  outcomes.push(ffprobe);

  let browser: BrowserResult | undefined;
  let browserVersionMajor: number | undefined;
  if (options.includeBrowser) {
    const chrome = await checkChrome(options.browserPath, options.signal);
    outcomes.push(chrome);
    if (chrome.ok && chrome.path) {
      browser = {
        executablePath: chrome.path,
        source: options.browserPath ? "env" : "cache",
      };
    }
    browserVersionMajor = chrome.versionMajor;
    const fonts = chrome.ok ? await checkFonts(options.signal) : undefined;
    if (fonts) outcomes.push(fonts);
  }

  if (options.includeDisk) {
    const diskPaths = [...new Set(options.diskPaths ?? [options.projectDir ?? "."])];
    outcomes.push(...diskPaths.map((path) => checkDisk(path)));
  }

  if (options.includeWindowsUnc) {
    const unc = checkWindowsUncPath(options.projectDir);
    if (unc) outcomes.push(unc);
  }

  return {
    outcomes,
    renderToolsReady: Boolean(ffmpeg.ok && ffprobe.versionOk && browser),
    ...(ffmpeg.ok && ffmpeg.path ? { ffmpegPath: ffmpeg.path } : {}),
    ...(ffprobe.path ? { ffprobePath: ffprobe.path } : {}),
    ...(browser ? { browser, browserInstall: describeBrowserInstall(browser.executablePath) } : {}),
    ...(ffmpeg.versionMajor != null ? { ffmpegVersionMajor: ffmpeg.versionMajor } : {}),
    ...(browserVersionMajor != null ? { browserVersionMajor } : {}),
  };
}
