/// <reference types="@webgpu/types" />
/**
 * Browser Manager
 *
 * Manages Puppeteer browser lifecycle: Chrome executable resolution,
 * launch args, pooled browser acquisition/release.
 */

import { explainChromeLaunchFailure, keepChromeLaunch } from "./chromeStartup.js";
import { withHyperframesBrowserMarker } from "@hyperframes/core/browser-marker";
import { buildChromeLaunchEnv } from "@hyperframes/core/chrome-env";
import { beginFrameRunsOn } from "./beginFramePlatform.js";
import {
  inAgentSandbox,
  machServiceDenied,
  oneProcessOverPipe,
  pipeLaunchClosedOnMac,
  sandboxDeniedRemediation,
} from "./sandboxLaunch.js";
import { scanHtmlOpeningTags } from "@hyperframes/parsers/html-attribute-spans";
import type { Browser, LaunchOptions, Page, PuppeteerNode } from "puppeteer-core";
import { openPage } from "./openPage.js";
import { logRenderTrace } from "../utils/renderTrace.js";
import { execFileSync } from "child_process";
import { existsSync, readdirSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import {
  browserPathFromEnv,
  chromeMajorCeiling,
  compareBrowserVersionsDescending,
  exceedsChromeCeiling,
  isManagedChromeDir,
  isPinnedHeadlessShell,
  pickSharedShell,
} from "./chromeHostCeiling.js";
import { DEFAULT_CONFIG, resolveRestrictPageNetwork, type EngineConfig } from "../config.js";
import {
  browserProxyArgs,
  createPublicOnlyProfile,
  logRefusal,
  pageServerDirectHost,
  startCaptureProxy,
} from "./publicNetwork/captureProxy.js";
import { removeTreeBestEffortAsync } from "@hyperframes/core/remove-tree";
import { getSystemTotalMb, LOW_MEMORY_TOTAL_MB_THRESHOLD } from "./systemMemory.js";
import {
  chromeSandboxArgs,
  chromeSandboxEnabled,
  launchWithChromeSandboxFallback,
} from "@hyperframes/core/chrome-sandbox";
import { describeWslGpuAccess, type WslHostFacts } from "./wslHost.js";
import {
  BrowserLeasePool,
  type BrowserLaunchFingerprint,
  type BrowserLease,
  type CaptureMode,
} from "./browserLeasePool.js";

export { BrowserLeasePool } from "./browserLeasePool.js";
export type {
  BrowserLaunchFingerprint,
  BrowserLease,
  BrowserPoolState,
  CaptureMode,
} from "./browserLeasePool.js";
import { foreignWritablePath, trustedCacheRoot } from "@hyperframes/core/cache-dir";
import { findTrustedExecutable } from "@hyperframes/parsers/ff-binaries";

let _puppeteer: PuppeteerNode | undefined;

let hostHandlesSigint = false;

/** Set while the host cancels renders on Ctrl+C; Puppeteer's own handler would exit before any cleanup ran. */
export function setHostHandlesSigint(owned: boolean): void {
  hostHandlesSigint = owned;
}

export const ownedLaunchOptions = () => ({ handleSIGINT: !hostHandlesSigint, pipe: true });

interface WebGlProbeInfo {
  hasWebGL: boolean;
  vendor: string;
  renderer: string;
  driver?: string;
}

export const SOFTWARE_WEBGL_RENDERER_TOKENS: readonly string[] = [
  "swiftshader",
  "llvmpipe",
  "lavapipe",
  "softpipe",
  "mesa offscreen",
  "microsoft basic render driver",
  "software rasterizer",
];

export function isSoftwareWebGlRenderer(rendererInfo: string): boolean {
  const renderer = rendererInfo.trim().toLowerCase();
  return SOFTWARE_WEBGL_RENDERER_TOKENS.some((token) => renderer.includes(token));
}

async function getPuppeteerCore(): Promise<PuppeteerNode> {
  if (_puppeteer) return _puppeteer;
  _puppeteer = (await import("puppeteer-core")).default;
  return _puppeteer;
}

export interface GpuProbeLifecycle {
  launch(puppeteer: PuppeteerNode, options: LaunchOptions): Promise<Browser>;
  close(browser: Browser): Promise<void>;
}

interface GpuProbeOptions {
  chromePath?: string;
  browserTimeout?: number;
  platform?: NodeJS.Platform;
  probeLifecycle?: GpuProbeLifecycle;
  wslHost?: WslHostFacts;
  sandbox?: boolean;
}

const GPU_PROBE_TIMEOUT_MS = 15_000;

function withGpuProbeTimeout<T>(probe: Promise<T>, signal?: AbortSignal): Promise<T> {
  return rejectAfter(
    probe,
    GPU_PROBE_TIMEOUT_MS,
    `GPU probe page did not answer within ${GPU_PROBE_TIMEOUT_MS}ms`,
    signal,
  );
}

/** Open a blank page for capture only if that page can use hardware WebGL. The caller owns Chrome. */
export async function openHardwareWebGlPage(
  browser: Browser,
  signal?: AbortSignal,
): Promise<Page | undefined> {
  signal?.throwIfAborted();
  try {
    const { page, info } = await withGpuProbeTimeout(readWebGlInfo(browser), signal);
    signal?.throwIfAborted();
    return resolveWebGlProbeMode(info) === "hardware" ? page : undefined;
  } catch (error) {
    signal?.throwIfAborted();
    warnBrowserGpuProbeFailed(formatProbeFailure(error));
    return undefined;
  }
}

async function probeHardwareWebGlInfo(
  ppt: PuppeteerNode,
  options: {
    args: string[];
    browserTimeout: number;
    executablePath: string | undefined;
    probeLifecycle?: GpuProbeLifecycle;
    env?: NodeJS.ProcessEnv;
  },
): Promise<WebGlProbeInfo> {
  let probeBrowser: Browser | undefined;
  try {
    probeBrowser = await launchWithChromeSandboxFallback(options.args, (args) => {
      const launchOptions: LaunchOptions = {
        ...ownedLaunchOptions(),
        headless: true,
        args: withHyperframesBrowserMarker(args),
        defaultViewport: { width: 64, height: 64 },
        executablePath: options.executablePath,
        env: buildChromeLaunchEnv(options.env),
        timeout: options.browserTimeout,
        waitForInitialPage: false,
      };
      return options.probeLifecycle
        ? options.probeLifecycle.launch(ppt, launchOptions)
        : ppt.launch(launchOptions);
    });
    absorbBrowserPipeErrors(probeBrowser);
    const browser = probeBrowser;
    return await withGpuProbeTimeout(
      readWebGlInfo(browser).then(async ({ info }) => ({
        ...info,
        driver: await readGpuDriver(browser),
      })),
    );
  } finally {
    if (probeBrowser) {
      if (options.probeLifecycle) await options.probeLifecycle.close(probeBrowser);
      else await closeBrowserAfterFailedProbe(probeBrowser);
    }
  }
}

async function readWebGlInfo(browser: Browser): Promise<{ page: Page; info: WebGlProbeInfo }> {
  const page = await openPage(browser);
  const info = await page.evaluate(() => {
    const unavailable = { hasWebGL: false, vendor: "", renderer: "" };
    const c = document.createElement("canvas");
    let gl = c.getContext("webgl") as WebGLRenderingContext | null;
    if (gl === null) {
      gl = c.getContext("experimental-webgl") as WebGLRenderingContext | null;
    }
    if (gl === null) return unavailable;
    const ext = gl.getExtension("WEBGL_debug_renderer_info") as {
      UNMASKED_VENDOR_WEBGL: number;
      UNMASKED_RENDERER_WEBGL: number;
    } | null;
    let vendorParam: number = gl.VENDOR;
    let rendererParam: number = gl.RENDERER;
    if (ext !== null) {
      vendorParam = ext.UNMASKED_VENDOR_WEBGL;
      rendererParam = ext.UNMASKED_RENDERER_WEBGL;
    }
    const vendor = gl.getParameter(vendorParam);
    const renderer = gl.getParameter(rendererParam);
    return {
      hasWebGL: true,
      vendor: vendor == null ? "" : String(vendor),
      renderer: renderer == null ? "" : String(renderer),
    };
  });
  return { page, info };
}

async function readGpuDriver(browser: Browser): Promise<string> {
  try {
    const cdp = await browser.target().createCDPSession();
    const { gpu } = await cdp.send("SystemInfo.getInfo");
    const device = gpu.devices[0];
    return device ? `${device.driverVendor} ${device.driverVersion}`.trim() : "";
  } catch {
    // expected: a Chrome build without SystemInfo; the GPU's name still identifies it
    return "";
  }
}

export type AcquiredBrowser = BrowserLease;

const CACHED_HEADLESS_SHELL_EXECUTABLES: Readonly<
  Record<string, readonly [directory: string, executable: string]>
> = {
  "darwin/arm64": ["chrome-headless-shell-mac-arm64", "chrome-headless-shell"],
  "darwin/x64": ["chrome-headless-shell-mac-x64", "chrome-headless-shell"],
  "linux/x64": ["chrome-headless-shell-linux64", "chrome-headless-shell"],
  "win32/ia32": ["chrome-headless-shell-win32", "chrome-headless-shell.exe"],
  "win32/x64": ["chrome-headless-shell-win64", "chrome-headless-shell.exe"],
};

function cachedHeadlessShellExecutable(
  hostPlatform = process.platform,
  hostArch = process.arch,
): readonly [directory: string, executable: string] | undefined {
  // Chrome for Testing cache entries are host-specific. Resolve exactly one
  // platform/architecture directory so a foreign binary cannot win by probe order.
  // Chrome for Testing does not publish Linux ARM64 binaries. Windows ARM64 can
  // emulate x64 only on supported Windows 11 builds, which this platform/arch-only
  // resolver cannot prove, so both hosts deliberately fall through to system
  // browser discovery instead of attempting a potentially foreign cached binary.
  return CACHED_HEADLESS_SHELL_EXECUTABLES[`${hostPlatform}/${hostArch}`];
}

function findCachedHeadlessShell(baseDir: string): string | undefined {
  if (!existsSync(baseDir)) return undefined;
  const executable = cachedHeadlessShellExecutable();
  if (!executable) return undefined;
  try {
    const ceiling = chromeMajorCeiling();
    const versions = readdirSync(baseDir).sort(compareBrowserVersionsDescending);
    for (const version of versions) {
      if (exceedsChromeCeiling(version, ceiling)) continue;
      const binary = join(baseDir, version, ...executable);
      if (isPinnedHeadlessShell(binary)) return binary;
    }
  } catch {
    // Ignore unreadable cache directories and continue browser discovery.
  }
  return undefined;
}

function findSharedHeadlessShell(baseDir: string): string | undefined {
  const executable = cachedHeadlessShellExecutable();
  if (!executable || !existsSync(baseDir)) return undefined;
  try {
    return pickSharedShell(readdirSync(baseDir), (version) => {
      const binary = join(baseDir, version, ...executable);
      return isPinnedHeadlessShell(binary) ? binary : undefined;
    });
  } catch {
    return undefined;
  }
}

function findManagedHeadlessShell(baseDir: string): string | undefined {
  const executable = cachedHeadlessShellExecutable();
  if (!executable || !existsSync(baseDir)) return undefined;
  try {
    const version = readdirSync(baseDir).find(isManagedChromeDir);
    const binary = version && join(baseDir, version, ...executable);
    return binary && isPinnedHeadlessShell(binary) ? binary : undefined;
  } catch {
    return undefined;
  }
}

/** The headless shell to render with: config.chromePath, a browser env var, else a pinned build from either cache. */
export function resolveHeadlessShellPath(
  config?: Partial<Pick<EngineConfig, "chromePath">>,
): string | undefined {
  if (config?.chromePath) {
    return config.chromePath;
  }
  const fromEnv = browserPathFromEnv();
  if (fromEnv) {
    if (!existsSync(fromEnv.path)) {
      throw new Error(
        `[BrowserManager] Chrome binary not found at ${fromEnv.name}="${fromEnv.path}". ` +
          "Run `hyperframes browser ensure` to re-download.",
      );
    }
    return fromEnv.path;
  }
  const root = trustedCacheRoot();
  const ours = join(root, "chrome", "chrome-headless-shell");
  const shared = join(homedir(), ".cache", "puppeteer", "chrome-headless-shell");
  const trusted = (binary: string | undefined) =>
    binary && !foreignWritablePath(binary, root) ? binary : undefined;
  return (
    trusted(findManagedHeadlessShell(ours)) ??
    findSharedHeadlessShell(shared) ??
    trusted(findCachedHeadlessShell(ours))
  );
}

/** The browser a render starts: a verified cached build or one the caller or the environment names. */
function launchableBrowserPath(config?: Partial<Pick<EngineConfig, "chromePath">>): string {
  const path = resolveHeadlessShellPath(config);
  if (path) return path;
  throw new Error(
    "[BrowserManager] No verified browser to render with. Run `npx hyperframes browser ensure`, " +
      "or name one in PRODUCER_HEADLESS_SHELL_PATH.",
  );
}

/** The full Chrome HDR capture starts: only one the environment names, as no full Chrome build is pinned. */
export function resolveFullChromePath(): string | undefined {
  const named = browserPathFromEnv();
  return named && existsSync(named.path) ? named.path : undefined;
}

// Preserve the producer-era export so re-export shims keep the same public API.
export const ENABLE_BROWSER_POOL = DEFAULT_CONFIG.enableBrowserPool;

// Flags only meaningful when Chrome's compositor is driven by
// HeadlessExperimental.beginFrame. If we fall back to screenshot mode they
// must be stripped — `--enable-begin-frame-control` in particular makes the
// compositor wait for frames we'll never send, producing blank screenshots.
const BEGINFRAME_ONLY_FLAGS = new Set([
  "--deterministic-mode",
  "--enable-begin-frame-control",
  "--disable-new-content-rendering-timeout",
  "--run-all-compositor-stages-before-draw",
  "--disable-threaded-animation",
  "--disable-threaded-scrolling",
  "--disable-checker-imaging",
  "--disable-image-animation-resync",
  "--enable-surface-synchronization",
]);

function stripBeginFrameFlags(args: readonly string[]): string[] {
  return args.filter((a) => !BEGINFRAME_ONLY_FLAGS.has(a));
}

const WHOLE_TILE_RASTER_FLAG = "--disable-partial-raster";

/**
 * Probe the complete HeadlessExperimental.beginFrame runtime contract.
 *
 * Domain registration alone is insufficient: BeginFrame control must be
 * enabled at launch and a renderer-ready target must return a real PNG.
 * Every operation shares one short deadline so a wedged CDP call cannot hold
 * a serverless cold start until Puppeteer's much longer protocol timeout.
 */
interface BeginFrameProbeResult {
  supported: boolean;
  detail: string;
  durationMs: number;
  timedOut?: boolean;
}

class BeginFrameProbeTimeout extends Error {}

const BEGINFRAME_PROBE_TIMEOUT_MS = 2000;
const BEGINFRAME_PROBE_RETRY_TIMEOUT_MS = 8000;
const BEGINFRAME_PROBE_CLEANUP_TIMEOUT_MS = 250;

async function awaitBeforeDeadline<T>(
  operation: Promise<T>,
  deadline: number,
  label: string,
): Promise<T> {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    throw new BeginFrameProbeTimeout(`beginFrame probe timeout before ${label}`);
  }
  return rejectAfter(
    operation,
    remainingMs,
    new BeginFrameProbeTimeout(`beginFrame probe timeout during ${label}`),
  );
}

async function rejectAfter<T>(
  operation: Promise<T>,
  timeoutMs: number,
  error: string | Error,
  signal?: AbortSignal,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        if (signal) {
          abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
        }
        timeout = setTimeout(
          () => reject(typeof error === "string" ? new Error(error) : error),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
    if (abort) signal?.removeEventListener("abort", abort);
  }
}

async function settleWithin(operation: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation.then(
        () => true,
        () => false,
      ),
      new Promise<false>((resolveTimeout) => {
        timeout = setTimeout(() => resolveTimeout(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function closeBrowserAfterFailedProbe(
  browser: Browser,
  timeoutMs = BEGINFRAME_PROBE_CLEANUP_TIMEOUT_MS,
): Promise<void> {
  if (await settleWithin(browser.close(), timeoutMs)) return;
  // A wedged CDP transport can make graceful close inherit Puppeteer's
  // multi-minute protocol timeout. Kill the owned process and disconnect so
  // screenshot fallback can launch promptly.
  try {
    browser.process()?.kill("SIGKILL");
  } catch {
    // Best effort; disconnect below still releases Puppeteer's transport.
  }
  await settleWithin(browser.disconnect(), timeoutMs);
}

// The probe keeps its renderer setup, bounded CDP sequence, PNG validation,
// diagnostics, and cleanup together so every failure uses one contract.
// fallow-ignore-next-line complexity
async function probeBeginFrameSupport(
  browser: Browser,
  timeoutMs = BEGINFRAME_PROBE_TIMEOUT_MS,
): Promise<BeginFrameProbeResult> {
  const started = Date.now();
  const deadline = started + timeoutMs;
  let page;
  let result: BeginFrameProbeResult;
  try {
    page = await awaitBeforeDeadline(openPage(browser), deadline, "newPage");
    // `browser.newPage()` resolves before a cold renderer has necessarily
    // submitted its first surface. Cloud Run exposed this as a false
    // "unsupported Chromium" result: probing the untouched about:blank
    // target raced renderer initialization, while the same binary passed
    // once a real document was ready. Navigate first so this tests protocol
    // capability rather than target-startup timing.
    await awaitBeforeDeadline(
      page.goto(
        "data:text/html,<style>html,body{margin:0;background:%23173}</style><div>hf-beginframe-probe</div>",
        { waitUntil: "domcontentloaded", timeout: timeoutMs },
      ),
      deadline,
      "navigation",
    );
    const client = await awaitBeforeDeadline(
      page.createCDPSession(),
      deadline,
      "CDP session creation",
    );
    await awaitBeforeDeadline(
      client.send("HeadlessExperimental.enable"),
      deadline,
      "HeadlessExperimental.enable",
    );
    await awaitBeforeDeadline(
      client.send("HeadlessExperimental.beginFrame", {
        frameTimeTicks: 0,
        interval: 33,
        noDisplayUpdates: true,
      }),
      deadline,
      "warm-up beginFrame",
    );
    let bytes = Buffer.alloc(0);
    let isPng = false;
    let attempts = 0;
    while (!isPng && Date.now() < deadline) {
      attempts += 1;
      const response = await awaitBeforeDeadline(
        client.send("HeadlessExperimental.beginFrame", {
          frameTimeTicks: 1000 + (attempts - 1) * 33,
          interval: 33,
          screenshot: { format: "png" },
        }),
        deadline,
        `screenshot beginFrame attempt ${attempts}`,
      );
      const screenshot = response.screenshotData ?? "";
      bytes = screenshot ? Buffer.from(screenshot, "base64") : Buffer.alloc(0);
      isPng =
        bytes.length >= 8 &&
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47;
      if (isPng || Date.now() + 10 >= deadline) break;
      await awaitBeforeDeadline(
        new Promise((resolveDelay) => setTimeout(resolveDelay, 10)),
        deadline,
        `screenshot retry delay ${attempts}`,
      );
    }
    if (!isPng) {
      const Failure = bytes.length === 0 ? BeginFrameProbeTimeout : Error;
      throw new Failure(
        `beginFrame screenshot returned ${bytes.length} bytes after ` +
          `${attempts} attempts in ${Date.now() - started}ms with signature ` +
          `${bytes.length >= 4 ? bytes.subarray(0, 4).toString("hex") : "<empty>"}`,
      );
    }
    await awaitBeforeDeadline(client.detach(), deadline, "CDP detach").catch(() => {});
    result = {
      supported: true,
      detail:
        `enable + warm-up + ${bytes.length}-byte PNG beginFrame succeeded ` +
        `after ${attempts} screenshot attempt(s)`,
      durationMs: Date.now() - started,
    };
  } catch (error) {
    result = {
      supported: false,
      detail: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - started,
      timedOut: error instanceof BeginFrameProbeTimeout,
    };
  }
  if (page && !(await settleWithin(page.close(), BEGINFRAME_PROBE_CLEANUP_TIMEOUT_MS))) {
    return { ...result, detail: `${result.detail}; probe page cleanup timed out` };
  }
  return result;
}

const verifiedBeginFrameLaunchKeys = new Set<string>();

function beginFrameProbeCacheKey(
  fingerprint: Readonly<BrowserLaunchFingerprint>,
  browserVersion: string,
): string {
  return JSON.stringify([fingerprint.executablePath ?? "", browserVersion, ...fingerprint.args]);
}

/** Test-only export for the renderer-readiness + PNG capability contract. */
export const _probeBeginFrameSupportForTests = probeBeginFrameSupport;
/** Test-only export for the forced browser-cleanup fallback. */
export const _closeBrowserAfterFailedProbeForTests = closeBrowserAfterFailedProbe;

/**
 * Outcome of the one-shot WebGL probe.
 *
 * `cause` distinguishes the two ways a probe lands on `"software"`, because
 * they need OPPOSITE remediation:
 *   - `"no-gpu"`  — the probe ran and Chrome reported a software renderer
 *                   (SwiftShader / llvmpipe). Remediation: GPU passthrough.
 *   - `"probe-error"` — the probe itself failed (Chrome couldn't launch, bad
 *                   executable path, sandbox denied). We have NO evidence
 *                   about the GPU either way; telling the operator to fix GPU
 *                   passthrough would send them chasing the wrong problem.
 */
interface GpuProbeOutcome {
  mode: "software" | "hardware";
  cause?: "no-gpu" | "probe-error";
  aborted?: true;
  /** Under WSL, what we checked on its GPU path (see describeWslGpuAccess). */
  wslAccess?: string[];
  /** On Linux (WSLg or a native Wayland session), Chrome reached the GPU only without WAYLAND_DISPLAY. */
  withoutWaylandDisplay?: boolean;
  gpu?: string;
}

/**
 * Cached *in-flight or resolved* probe Promise, shared by BOTH the `"auto"`
 * and explicit `"hardware"` entry points of `resolveBrowserGpuMode`.
 *
 * Caching the Promise (rather than the resolved value) deduplicates concurrent
 * callers — the parallel coordinator runs N workers via `Promise.all`, so a
 * `--workers 4` render against a no-GPU host would otherwise fire 4
 * simultaneous probe Chromes. The first call assigns the Promise and every
 * other concurrent caller awaits the same one, paying the ~240 ms probe cost
 * exactly once per process lifetime.
 */
let _autoBrowserGpuModeCache: Promise<GpuProbeOutcome> | undefined;

/** Test-only: reset the cached probe result. */
export function _resetAutoBrowserGpuModeCacheForTests(): void {
  _autoBrowserGpuModeCache = undefined;
  _unverifiedHardwareGpuWarned = false;
  _wslSoftwareNoteLogged = false;
}

async function getPuppeteerOrNull(): Promise<PuppeteerNode | null> {
  try {
    return await getPuppeteerCore();
  } catch {
    return null;
  }
}

function getHardwareGpuProbeArgs(platform: NodeJS.Platform, sandbox: boolean): string[] {
  return [
    ...chromeSandboxArgs(sandbox),
    "--disable-dev-shm-usage",
    "--enable-webgl",
    "--ignore-gpu-blocklist",
    ...getBrowserGpuArgs("hardware", platform),
  ];
}

function resolveWebGlProbeMode(info: WebGlProbeInfo, label = ""): "software" | "hardware" {
  const hardware =
    info.hasWebGL &&
    (info.vendor.trim() || info.renderer.trim()) &&
    !isSoftwareWebGlRenderer(info.renderer);
  const resolved = hardware ? "hardware" : "software";
  logResolvedBrowserGpuMode(resolved, label + describeWebGlProbe(info));
  return resolved;
}

function describeWebGlProbe(info: WebGlProbeInfo): string {
  if (!info.hasWebGL) return "WebGL unavailable";
  return `WebGL renderer vendor=${JSON.stringify(info.vendor)} renderer=${JSON.stringify(info.renderer)}`;
}

function formatProbeFailure(err: unknown): string {
  return `probe failed (${err instanceof Error ? err.message : String(err)})`;
}

async function probeAutoBrowserGpuMode(options: GpuProbeOptions): Promise<GpuProbeOutcome> {
  const ppt = await getPuppeteerOrNull();

  if (ppt === null) {
    warnBrowserGpuProbeFailed("puppeteer unavailable");
    return { mode: "software", cause: "probe-error" };
  }

  const probed = await probeWebGlMode(ppt, options);
  if (probed.mode === "hardware") return probed;
  // Chrome 150+ uses Wayland EGL here, which lacks offscreen configs: https://issues.chromium.org/issues/567222741
  if (
    (options.platform ?? process.platform) === "linux" &&
    process.env.WAYLAND_DISPLAY !== undefined
  ) {
    const env = envWithoutWaylandDisplay();
    const retried = await probeWebGlMode(ppt, options, env, "without WAYLAND_DISPLAY: ");
    if (retried.mode === "hardware") return { ...retried, withoutWaylandDisplay: true };
  }
  return { ...probed, ...wslAccess(options) };
}

async function probeWebGlMode(
  ppt: PuppeteerNode,
  options: GpuProbeOptions,
  env?: NodeJS.ProcessEnv,
  label = "",
): Promise<GpuProbeOutcome> {
  try {
    const info = await probeHardwareWebGlInfo(ppt, {
      args: getHardwareGpuProbeArgs(
        options.platform ?? process.platform,
        options.sandbox ?? chromeSandboxEnabled(),
      ),
      browserTimeout: options.browserTimeout ?? DEFAULT_CONFIG.browserTimeout,
      executablePath: launchableBrowserPath({ chromePath: options.chromePath }),
      probeLifecycle: options.probeLifecycle,
      env,
    });
    const resolved = resolveWebGlProbeMode(info, label);
    return resolved === "hardware"
      ? { mode: "hardware", gpu: [info.renderer, info.driver].filter(Boolean).join(" | ") }
      : { mode: "software", cause: "no-gpu" };
  } catch (err) {
    warnBrowserGpuProbeFailed(label + formatProbeFailure(err));
    const aborted = err instanceof Error && err.name === "AbortError";
    return { mode: "software", cause: "probe-error", ...(aborted && { aborted }) };
  }
}

function envWithoutWaylandDisplay(): NodeJS.ProcessEnv {
  const { WAYLAND_DISPLAY: _wslg, ...env } = process.env;
  return env;
}

// ANGLE and Dawn load SwiftShader via VK_ICD_FILENAMES, which these override or filter:
// https://github.com/KhronosGroup/Vulkan-Loader/blob/main/docs/LoaderDriverInterface.md
const VULKAN_VARS_THAT_OVERRIDE_SWIFTSHADER = [
  "VK_DRIVER_FILES",
  "VK_LOADER_DRIVERS_SELECT",
  "VK_LOADER_DRIVERS_DISABLE",
];

function launchEnv(fingerprint: Readonly<BrowserLaunchFingerprint>): NodeJS.ProcessEnv {
  if (fingerprint.withoutWaylandDisplay) return buildChromeLaunchEnv(envWithoutWaylandDisplay());
  const env = buildChromeLaunchEnv();
  const swiftShader = fingerprint.args.some(
    (arg) => arg === "--use-angle=swiftshader" || arg === "--use-vulkan=swiftshader",
  );
  if (swiftShader) for (const name of VULKAN_VARS_THAT_OVERRIDE_SWIFTSHADER) delete env[name];
  return env;
}

export async function probedHardwareGpu(): Promise<string | undefined> {
  const outcome = await _autoBrowserGpuModeCache;
  return outcome?.mode === "hardware" ? outcome.gpu || undefined : undefined;
}

/** True when a `resolvedMode` render must launch without WAYLAND_DISPLAY to reach the GPU. */
export async function captureWithoutWaylandDisplay(
  resolvedMode: "software" | "hardware",
): Promise<boolean> {
  if (resolvedMode !== "hardware") return false;
  return (await _autoBrowserGpuModeCache)?.withoutWaylandDisplay === true;
}

function wslAccess(options: GpuProbeOptions): Pick<GpuProbeOutcome, "wslAccess"> {
  const lines = describeWslGpuAccess(options.wslHost);
  return lines ? { wslAccess: lines } : {};
}

/**
 * Resolve `browserGpuMode` to a concrete `"software" | "hardware"` answer.
 *
 * For `"software"` this is a pure pass-through. For `"auto"` it launches a
 * tiny Chrome with the platform's hardware GPU args, runs a one-shot WebGL
 * availability probe, and falls back to `"software"` if hardware-mode WebGL
 * is unavailable. The Promise is cached for the process lifetime, so
 * concurrent callers (parallel workers) share the same probe.
 *
 * `"hardware"` (an explicit `--browser-gpu` / `PRODUCER_BROWSER_GPU_MODE=
 * hardware`) is honoured verbatim — the operator asked for it — but runs the
 * SAME probe to VERIFY it, because Chrome's hardware GL args are advisory:
 * with no usable GPU in the sandbox (no `/dev/dri`, no NVIDIA container
 * runtime, missing EGL/driver libraries) Chrome silently falls back to
 * software WebGL and the render just runs at CPU speed. Without this check
 * the only trace is a buried `Automatic fallback to software WebGL` browser
 * warning — heygen-com/hyperframes#2967 rendered 19186 frames on CPU while
 * `--browser-gpu` was set and nothing said so. The probe result never
 * changes the returned mode; it only makes the fallback loud.
 *
 * Any probe failure (Chrome launch error, navigation timeout, missing canvas
 * API, etc.) is treated as a `"software"` result. The render path with
 * SwiftShader always works, so a misclassification toward software is the
 * safe failure mode; misclassifying toward hardware would error on the real
 * render.
 */
async function sharedGpuProbe(options: GpuProbeOptions): Promise<GpuProbeOutcome> {
  const shared = (_autoBrowserGpuModeCache ??= probeAutoBrowserGpuMode(options));
  const outcome = await shared;
  if (!outcome.aborted) return outcome;
  if (_autoBrowserGpuModeCache === shared) _autoBrowserGpuModeCache = undefined;
  const own = await probeAutoBrowserGpuMode(options);
  if (!own.aborted) _autoBrowserGpuModeCache ??= Promise.resolve(own);
  return own;
}

export function resolveBrowserGpuMode(
  mode: EngineConfig["browserGpuMode"],
  options: GpuProbeOptions = {},
): Promise<"software" | "hardware"> {
  if (mode === "software") return Promise.resolve(mode);

  const probe = sharedGpuProbe(options);
  if (mode === "auto") {
    return probe.then((probed) => {
      if (probed.mode === "software" && probed.wslAccess && !_wslSoftwareNoteLogged) {
        _wslSoftwareNoteLogged = true;
        console.error(buildWslSoftwareNote(probed));
      }
      return probed.mode;
    });
  }

  return probe.then((probed) => {
    // Warn once per cache lifetime, not once per caller: `createCaptureSession`
    // resolves the mode for the probe browser AND every parallel worker, so
    // an un-deduplicated warning prints N+1 times and buries itself.
    if (probed.mode === "software" && !_unverifiedHardwareGpuWarned) {
      _unverifiedHardwareGpuWarned = true;
      console.warn(buildUnverifiedHardwareGpuWarning(options.platform ?? process.platform, probed));
    }
    return "hardware";
  });
}

/**
 * Latch for the explicit-hardware-probed-to-software warning: fires once per
 * cache lifetime (re-armed by `_resetAutoBrowserGpuModeCacheForTests`).
 */
let _unverifiedHardwareGpuWarned = false;
let _wslSoftwareNoteLogged = false;

/** Auto mode under WSL selected software: say so, with what we checked. */
function buildWslSoftwareNote({ cause, wslAccess = [] }: GpuProbeOutcome): string {
  const check =
    cause === "probe-error"
      ? "the GPU check could not finish (see the probe line above)"
      : "the GPU check found no hardware GPU";
  return [
    `[hyperframes] WSL: ${check}, so this render uses software WebGL (SwiftShader) and runs ` +
      "at CPU speed.",
    ...wslAccess,
    "  Pass --no-browser-gpu to skip the GPU check and render in software.",
  ].join("\n");
}

/**
 * Warning text for "you asked for hardware GPU and we could not confirm it".
 *
 * Splits on `cause` because the two failure shapes need opposite remediation.
 * A probe that RAN and saw SwiftShader is a GPU-passthrough problem. A probe
 * that could not run tells us nothing about the GPU — pointing that operator
 * at `--gpus all` would send them chasing a phantom while their Chrome
 * install is the actual fault.
 */
function buildUnverifiedHardwareGpuWarning(
  platform: NodeJS.Platform | string,
  { cause, wslAccess }: GpuProbeOutcome,
): string {
  if (cause === "probe-error") {
    return (
      "[hyperframes] browserGpuMode=hardware was requested, but the GPU probe could not run, " +
      "so hardware acceleration is UNVERIFIED. If Chrome falls back to software WebGL the " +
      "capture will run at CPU speed. Honouring the explicit request anyway.\n" +
      "  This is a probe failure, not evidence of a missing GPU: see the " +
      "`browserGpuMode probe → software (probe failed ...)` line above for the underlying " +
      "error, which usually means Chrome could not launch (bad HYPERFRAMES_BROWSER_PATH, " +
      "missing shared libraries, or a denied sandbox) rather than a GPU problem.\n" +
      "  Run `hyperframes doctor` to check the Chrome install." +
      (wslAccess
        ? ["", "  Under WSL, a GPU path that is slow to start or unreachable can also cause it:"]
            .concat(wslAccess)
            .join("\n")
        : "")
    );
  }
  const remediation =
    wslAccess?.join("\n") ??
    (platform === "linux"
      ? "  Inside Docker, the container needs GPU passthrough: `--gpus all` with the NVIDIA " +
        "Container Toolkit installed, or `--device /dev/dri` for Mesa/AMD/Intel. The image " +
        "also needs the matching userspace driver + libEGL. Verify with " +
        "`hyperframes render --browser-gpu` and watch for this warning disappearing."
      : "  Check that the host exposes a GPU to this process and that the graphics drivers " +
        "are installed.");
  return (
    "[hyperframes] browserGpuMode=hardware was requested, but the WebGL probe found no " +
    "hardware GPU, so Chrome will silently fall back to software WebGL and the capture will " +
    "run at CPU speed. Honouring the explicit request anyway.\n" +
    `${remediation}\n` +
    "  Pass --no-browser-gpu to select deterministic SwiftShader instead of waiting on a " +
    "hardware path that is not there."
  );
}

/**
 * The GPU probe outcome, once per process, as a trace line under HF_DEBUG_RENDER=1, so a
 * regression to "always software even with a GPU present" shows when debugging. A probe that
 * could not run warns on every run instead: the render drops to software unasked. Stderr keeps
 * it out of stdout pipelines. Says "probe" rather than "auto" because explicit
 * `browserGpuMode=hardware` runs the same probe to verify itself.
 */
function logResolvedBrowserGpuMode(resolved: "hardware" | "software", reason: string): void {
  logRenderTrace(`[hyperframes] browserGpuMode probe → ${resolved} (${reason})`);
}

function warnBrowserGpuProbeFailed(reason: string): void {
  console.error(`[hyperframes] browserGpuMode probe → software (${reason})`);
}

type BrowserLaunchConfig = Partial<
  Pick<
    EngineConfig,
    "browserTimeout" | "protocolTimeout" | "chromePath" | "forceScreenshot" | "windowsBeginFrame"
  >
> & { withoutWaylandDisplay?: boolean; pageServerUrl?: string; signal?: AbortSignal };

function createBrowserLaunchFingerprint(
  chromeArgs: string[],
  config?: BrowserLaunchConfig,
): BrowserLaunchFingerprint {
  const launchConfig = {
    browserTimeout: DEFAULT_CONFIG.browserTimeout,
    protocolTimeout: DEFAULT_CONFIG.protocolTimeout,
    forceScreenshot: DEFAULT_CONFIG.forceScreenshot,
    windowsBeginFrame: DEFAULT_CONFIG.windowsBeginFrame,
    ...config,
  };
  const headlessShell = launchableBrowserPath(launchConfig);
  // The launch arguments are the authoritative capture-mode contract.
  // A caller can pass `forceScreenshot:false` while a later safety clamp
  // deliberately omits BeginFrame control flags. Inferring solely from the
  // raw config in that case makes BrowserManager probe a capability it never
  // enabled, then mislabel the result as an unsupported Chromium build.
  const beginFrameControlEnabled = chromeArgs.includes("--enable-begin-frame-control");
  const requestedCaptureMode: CaptureMode =
    headlessShell &&
    beginFrameRunsOn(process.platform, launchConfig.windowsBeginFrame) &&
    !launchConfig.forceScreenshot &&
    beginFrameControlEnabled
      ? "beginframe"
      : "screenshot";
  return {
    args:
      requestedCaptureMode === "beginframe" && !chromeArgs.includes(WHOLE_TILE_RASTER_FLAG)
        ? [...chromeArgs, WHOLE_TILE_RASTER_FLAG]
        : chromeArgs,
    executablePath: headlessShell,
    withoutWaylandDisplay: launchConfig.withoutWaylandDisplay === true,
    browserTimeoutMs: launchConfig.browserTimeout,
    protocolTimeoutMs: launchConfig.protocolTimeout,
    requestedCaptureMode,
    publicOnly: resolveRestrictPageNetwork()
      ? {
          pageServerHost:
            launchConfig.pageServerUrl && pageServerDirectHost(launchConfig.pageServerUrl),
        }
      : undefined,
  };
}

/** Test-only export for launch-argument/capture-mode agreement. */
export const _createBrowserLaunchFingerprintForTests = createBrowserLaunchFingerprint;
export const _publicOnlyNetworkForTests = publicOnlyNetwork;

export async function acquireBrowser(
  chromeArgs: string[],
  config?: BrowserLaunchConfig & Partial<Pick<EngineConfig, "enableBrowserPool">>,
): Promise<AcquiredBrowser> {
  const enablePool = config?.enableBrowserPool ?? DEFAULT_CONFIG.enableBrowserPool;
  return browserLeasePool.acquire(
    createBrowserLaunchFingerprint(chromeArgs, config),
    enablePool,
    config?.signal,
  );
}

/** An agent's macOS seatbelt allows one launch shape only: Chrome in one process over a pipe. */
async function launchInsideSandbox(ppt: PuppeteerNode, options: LaunchOptions): Promise<Browser> {
  const sandboxed = inAgentSandbox();
  try {
    return await ppt.launch(sandboxed ? oneProcessOverPipe(options) : options);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const refused = machServiceDenied(message) || pipeLaunchClosedOnMac(error);
    if (process.platform !== "darwin" || sandboxed || !refused) throw error;
    return ppt.launch(oneProcessOverPipe(options));
  }
}

async function publicOnlyNetwork(pageServerHost: string | undefined) {
  const proxy = await startCaptureProxy(undefined, logRefusal);
  try {
    const userDataDir = await createPublicOnlyProfile("hf-render-profile-");
    return {
      args: browserProxyArgs(proxy.url, pageServerHost),
      userDataDir,
      async close() {
        await proxy.close();
        await removeTreeBestEffortAsync(userDataDir);
      },
    };
  } catch (error) {
    await proxy.close();
    throw error;
  }
}

// fallow-ignore-next-line complexity
async function launchBrowser(
  fingerprint: Readonly<BrowserLaunchFingerprint>,
  signal?: AbortSignal,
): Promise<{ browser: Browser; captureMode: CaptureMode }> {
  const throwIfAborted = () => {
    if (!signal?.aborted) return;
    throw signal.reason instanceof Error ? signal.reason : new Error("Browser launch aborted");
  };
  throwIfAborted();
  const ppt = await getPuppeteerCore();
  throwIfAborted();
  const env = launchEnv(fingerprint);
  let captureMode = fingerprint.requestedCaptureMode;
  let browser: Browser | undefined;
  const network = fingerprint.publicOnly
    ? await publicOnlyNetwork(fingerprint.publicOnly.pageServerHost)
    : undefined;
  const browserArgs = network ? [...fingerprint.args, ...network.args] : fingerprint.args;
  const launch = (args: readonly string[]) => {
    throwIfAborted();
    let attempted = args;
    return launchWithChromeSandboxFallback(args, (launchArgs) => {
      throwIfAborted();
      attempted = launchArgs;
      return launchInsideSandbox(ppt, {
        ...ownedLaunchOptions(),
        headless: true,
        args: withHyperframesBrowserMarker(launchArgs),
        defaultViewport: null,
        userDataDir: network?.userDataDir,
        executablePath: fingerprint.executablePath,
        env,
        timeout: fingerprint.browserTimeoutMs,
        protocolTimeout: fingerprint.protocolTimeoutMs,
        signal,
      });
    })
      .then((launched) => {
        absorbBrowserPipeErrors(launched);
        keepChromeLaunch(launched, env);
        return launched;
      })
      .catch(async (error: unknown) => {
        throwIfAborted();
        const remediation =
          process.platform === "darwin" &&
          sandboxDeniedRemediation(error instanceof Error ? error.message : "");
        if (remediation) throw new Error(remediation, { cause: error });
        const defaults = await ppt.defaultArgs({
          headless: true,
          args: withHyperframesBrowserMarker(attempted),
        });
        throw await explainChromeLaunchFailure(error, fingerprint.executablePath, defaults, {
          env,
        });
      });
  };
  const probe = (target: Browser, timeoutMs?: number) =>
    probeBeginFrameSupport(target, timeoutMs).catch((error) => ({
      supported: true,
      detail: `probe harness error ignored: ${error instanceof Error ? error.message : String(error)}`,
      durationMs: 0,
      timedOut: false,
    }));
  const launchScreenshot = (why: string) => {
    console.warn(`[BrowserManager] ${why}; falling back to screenshot mode.`);
    captureMode = "screenshot";
    return launch(stripBeginFrameFlags(browserArgs));
  };
  // A Chrome that refuses BeginFrame flags at launch gets the same screenshot fallback as one failing the probe.
  const launchBeginFrame = () =>
    launch(browserArgs).catch((error: unknown) => {
      throwIfAborted();
      const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
      return launchScreenshot(`BeginFrame launch failed: ${reason}`);
    });
  try {
    throwIfAborted();
    browser = await (captureMode === "beginframe" ? launchBeginFrame() : launch(browserArgs));
    throwIfAborted();

    const browserVersion = await browser.version().catch(() => "unknown");
    throwIfAborted();
    const gpuFlags = fingerprint.args.filter(
      (a) => a.startsWith("--use-gl=") || a.startsWith("--use-angle="),
    );
    if (process.env.HF_DEBUG_RENDER === "1")
      console.error(
        `[BrowserManager] Browser launched (${browserVersion}, ${captureMode}, gl=${gpuFlags.join(" ") || "default"}, headlessShell=${!!fingerprint.executablePath}, platform=${process.platform})`,
      );

    if (captureMode === "beginframe") {
      const probeKey = beginFrameProbeCacheKey(fingerprint, browserVersion);
      if (!verifiedBeginFrameLaunchKeys.has(probeKey)) {
        let result = await probe(browser);
        throwIfAborted();
        if (!result.supported && result.timedOut) {
          console.warn(
            `[BrowserManager] HeadlessExperimental.beginFrame probe timed out after ${result.durationMs}ms: ` +
              `${result.detail}; retrying once with a longer budget.`,
          );
          await closeBrowserAfterFailedProbe(browser);
          browser = await launchBeginFrame();
          if (captureMode === "beginframe") {
            result = await probe(browser, BEGINFRAME_PROBE_RETRY_TIMEOUT_MS);
          }
          throwIfAborted();
        }
        if (captureMode === "beginframe" && !result.supported) {
          await closeBrowserAfterFailedProbe(browser);
          browser = undefined;
          browser = await launchScreenshot(
            `HeadlessExperimental.beginFrame probe failed after ${result.durationMs}ms: ${result.detail}`,
          );
        } else if (
          captureMode === "beginframe" &&
          result.supported &&
          !result.detail.startsWith("probe harness error ignored:")
        ) {
          verifiedBeginFrameLaunchKeys.add(probeKey);
        }
      }
    }

    throwIfAborted();
    if (network) browser.once("disconnected", () => void network.close());
    return { browser, captureMode };
  } catch (error) {
    await browser?.close().catch(() => {});
    await network?.close();
    throw error;
  }
}

const guardedBrowserPipes = new WeakSet<NodeJS.EventEmitter>();

// Puppeteer's PipeTransport.close() drops its pipe error listener; absorb late EPIPE/ECONNRESET on dying browsers.
export function absorbBrowserPipeErrors(browser: Browser): void {
  const proc = (
    browser as unknown as {
      process?: () => {
        stdio?: ReadonlyArray<NodeJS.EventEmitter | null | undefined>;
      } | null;
    }
  ).process?.();
  for (const stream of proc?.stdio ?? []) {
    if (!stream || guardedBrowserPipes.has(stream)) continue;
    guardedBrowserPipes.add(stream);
    stream.on("error", () => {});
  }
}

function forceCloseBrowserProcess(browser: Browser): void {
  absorbBrowserPipeErrors(browser);
  const proc = (
    browser as unknown as {
      process?: () => {
        kill: (signal?: NodeJS.Signals) => boolean;
        killed?: boolean;
      } | null;
    }
  ).process?.();
  if (proc && !proc.killed) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // Best-effort cleanup.
    }
  }
  try {
    browser.disconnect();
  } catch {
    // Best-effort cleanup.
  }
}

const browserLeasePool = new BrowserLeasePool({
  launch: launchBrowser,
  close: async (browser) => browser.close(),
  forceClose: forceCloseBrowserProcess,
});

export async function releaseBrowser(
  browser: Browser,
  _config?: Partial<Pick<EngineConfig, "enableBrowserPool">>,
): Promise<void> {
  await browserLeasePool.releaseByBrowser(browser);
}

export function forceReleaseBrowser(browser: Browser): void {
  browserLeasePool.forceReleaseByBrowser(browser);
}

/**
 * Forcefully close the pooled browser if one exists, regardless of refCount.
 * Used for explicit cleanup at process exit or between independent render jobs
 * that should not share browser state.
 */
export async function drainBrowserPool(): Promise<void> {
  await browserLeasePool.drain();
}

/** Terminal shutdown: drains the pool and makes every later acquire() reject. */
export async function closeBrowserPool(): Promise<void> {
  await browserLeasePool.close();
}

/** Test-only: reset all pool state. */
export function _resetBrowserPoolForTests(): void {
  browserLeasePool.reset();
  verifiedBeginFrameLaunchKeys.clear();
}

/** Test-only: inject a mock PuppeteerNode so tests bypass the dynamic import. */
export function _setPuppeteerForTests(mock: PuppeteerNode | undefined): void {
  _puppeteer = mock;
}

let _cachedVramMb: number | null = null;

function probeNvidiaVramMb(): number | null {
  if (_cachedVramMb !== null) return _cachedVramMb;
  try {
    const nvidiaSmi = findTrustedExecutable("nvidia-smi");
    if (!nvidiaSmi) return null;
    // Synchronous, runs once per process (cached). ~50ms on typical systems.
    const out = execFileSync(
      nvidiaSmi,
      ["--query-gpu=memory.total", "--format=csv,noheader,nounits"],
      {
        timeout: 3000,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    ).trim();
    const mb = parseInt(out.split("\n")[0] ?? "", 10);
    if (Number.isFinite(mb) && mb > 0) {
      _cachedVramMb = mb;
      return mb;
    }
  } catch {
    // nvidia-smi not available or no NVIDIA GPU
  }
  return null;
}

function getGpuMemBudgetMb(): number {
  const vram = probeNvidiaVramMb();
  if (vram) return Math.min(vram, 16384);

  const total = getSystemTotalMb();
  if (total < 4096) return 512;
  if (total <= LOW_MEMORY_TOTAL_MB_THRESHOLD) return 1024;
  return Math.min(Math.floor(total / 2), 16384);
}

function getLowMemoryFlags(): string[] {
  const total = getSystemTotalMb();
  if (total > LOW_MEMORY_TOTAL_MB_THRESHOLD) return [];
  const heapMb = total < 4096 ? 256 : 512;
  return [`--js-flags=--max-old-space-size=${heapMb}`];
}

export interface BuildChromeArgsOptions {
  width: number;
  height: number;
  captureMode?: CaptureMode;
  platform?: NodeJS.Platform;
  /** The composition declares `data-requires-webgpu`; forces the WebGPU flag even in "software" mode. */
  requiresWebGpu?: boolean;
  injectsVideoFrames?: boolean;
  sandbox?: boolean;
  deviceScaleFactor?: number;
  largeRasterTiles?: boolean;
}

const CANVAS_DRAW_ELEMENT_FEATURE_FLAG = "--enable-features=CanvasDrawElement";
const WEBGPU_FLAG = "--enable-unsafe-webgpu";
const DISABLE_DXC_FLAG = "--disable-dawn-features=use_dxc";

type GpuConfig = Partial<
  Pick<EngineConfig, "browserGpuMode" | "disableGpu" | "chromePath" | "allowSoftwareWebGpu">
>;

/**
 * Whether this launch renders WebGPU on SwiftShader: the composition needs it, the render opted in, no GPU is in use.
 * SwiftShader draws canvas WebGPU only via Vulkan with GPU compositing on, and not at all under --disable-gpu.
 */
export function usesSoftwareWebGpu(
  requiresWebGpu: boolean | undefined,
  config?: GpuConfig,
): boolean {
  return (
    !!requiresWebGpu &&
    !!config?.allowSoftwareWebGpu &&
    !(config.disableGpu ?? DEFAULT_CONFIG.disableGpu) &&
    (config.browserGpuMode ?? DEFAULT_CONFIG.browserGpuMode) === "software"
  );
}

export const DISABLE_FRAME_RATE_LIMIT_FLAG = "--disable-frame-rate-limit";

function frameRateLimitArgs(platform: NodeJS.Platform, injectsVideoFrames?: boolean): string[] {
  return platform === "darwin" && injectsVideoFrames === false
    ? [DISABLE_FRAME_RATE_LIMIT_FLAG]
    : [];
}

const MIN_LARGE_RASTER_TILE_PX = 512;

/** Chrome redoes a filter once per raster tile, so a quarter of the frame each draws zoomed glows far faster. */
function largeRasterTileArgs(options: BuildChromeArgsOptions): string[] {
  if (!options.largeRasterTiles) return [];
  const half = (cssPx: number) =>
    Math.max(MIN_LARGE_RASTER_TILE_PX, Math.ceil((cssPx * (options.deviceScaleFactor ?? 1)) / 2));
  return [
    `--default-tile-width=${half(options.width)}`,
    `--default-tile-height=${half(options.height)}`,
  ];
}

export function buildChromeArgs(options: BuildChromeArgsOptions, config?: GpuConfig): string[] {
  const platform = options.platform ?? process.platform;
  const gpuDisabled = config?.disableGpu ?? DEFAULT_CONFIG.disableGpu;
  const browserGpuMode = gpuDisabled
    ? "software"
    : (config?.browserGpuMode ?? DEFAULT_CONFIG.browserGpuMode);
  const softwareWebGpu = usesSoftwareWebGpu(options.requiresWebGpu, config);
  // Headless capture flags, a profile close to Puppeteer's defaults, Playwright's and Remotion's.
  const chromeArgs = [
    ...chromeSandboxArgs(options.sandbox),
    "--disable-dev-shm-usage",
    softwareWebGpu
      ? `${CANVAS_DRAW_ELEMENT_FEATURE_FLAG},Vulkan`
      : CANVAS_DRAW_ELEMENT_FEATURE_FLAG,
    "--enable-webgl",
    "--ignore-gpu-blocklist",
    ...getBrowserGpuArgs(browserGpuMode, platform),
    "--font-render-hinting=none",
    "--disable-lcd-text",
    "--force-color-profile=srgb",
    "--force-device-scale-factor=1",
    `--window-size=${options.width},${options.height}`,
    // Prevent Chrome from throttling background tabs/timers — critical when the
    // page is offscreen during headless capture
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-media-suspend",
    // Reduce overhead from unused Chrome features
    "--disable-breakpad",
    "--disable-component-extensions-with-background-pages",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-hang-monitor",
    "--disable-ipc-flooding-protection",
    "--disable-popup-blocking",
    "--disable-sync",
    "--disable-component-update",
    "--disable-domain-reliability",
    "--disable-print-preview",
    "--no-pings",
    // Memory — scale GPU budget to available system RAM
    `--force-gpu-mem-available-mb=${getGpuMemBudgetMb()}`,
    "--disk-cache-size=268435456",
    ...getLowMemoryFlags(),
    // Disable features that add overhead
    "--disable-features=AudioServiceOutOfProcess,IsolateOrigins,site-per-process,Translate,BackForwardCache,IntensiveWakeUpThrottling",
    // Allow AudioContext to start without a user gesture in headless Chrome.
    // Without this flag, any code path that constructs an AudioContext
    // (including GSAP tweening an <audio> element's volume) triggers the
    // autoplay policy and causes the AudioContext to stay suspended. The
    // frame-capture loop then blocks waiting for it, deadlocking the render.
    "--autoplay-policy=no-user-gesture-required",
  ];

  if (browserGpuMode !== "software" || options.requiresWebGpu) {
    chromeArgs.push(WEBGPU_FLAG);
    if (platform === "win32") {
      chromeArgs.push(DISABLE_DXC_FLAG);
    }
  }
  if (softwareWebGpu) chromeArgs.push("--use-vulkan=swiftshader");

  // SwiftShader's GPU compositor can retain a transformed layer for several
  // sequential frames after a GSAP yoyo/reversal, and it re-presents stale
  // raster for a partially invalidated layer: content already drawn in an
  // earlier seek is never cleared, so successive captures accumulate copies of
  // it (HF#3049 — a moving SVG group smears wider on every frame, and static
  // siblings appear duplicated one band lower). The DOM and timeline are
  // already at the requested time; the defect is in the compositor surface both
  // BeginFrame and Page.captureScreenshot read, so it is not specific to a
  // capture mode — it is specific to compositing on SwiftShader.
  //
  // Routing compositing through Chrome's software path is the only mitigation
  // that holds: capture-side changes (fromSurface, captureBeyondViewport, a
  // second capture, extra rAF ticks, a 250ms settle) and every raster/tiling
  // flag (--disable-partial-raster, --disable-checker-imaging, --disable-zero-copy,
  // forced tile sizes) leave the accumulation untouched. The cost is that
  // SwiftShader rasterizes thin strokes and glyph edges slightly differently
  // (antialiased edges only — measured on HF#3049's frame 0: 96 opaque pixels
  // differ, by 1/255). Duplicated content in 68% of frames is the worse defect.
  //
  // Chromium 160 removed --disable-gpu-compositing; pairing --disable-gpu keeps CPU compositing
  // until https://issues.chromium.org/issues/535256667 lands (also covers disableGpu=true).
  if (browserGpuMode === "software" && !softwareWebGpu) {
    chromeArgs.push("--disable-gpu-compositing", "--disable-gpu", ...largeRasterTileArgs(options));
  }

  chromeArgs.push(WHOLE_TILE_RASTER_FLAG);

  // BeginFrame flags — only when using chrome-headless-shell where beginFrameRunsOn allows
  if (options.captureMode !== "screenshot") {
    chromeArgs.push(
      "--deterministic-mode",
      "--enable-begin-frame-control",
      "--disable-new-content-rendering-timeout",
      "--run-all-compositor-stages-before-draw",
      "--disable-threaded-animation",
      "--disable-threaded-scrolling",
      "--disable-checker-imaging",
      "--disable-image-animation-resync",
      "--enable-surface-synchronization",
    );
  } else {
    chromeArgs.push(...frameRateLimitArgs(platform, options.injectsVideoFrames));
  }

  return chromeArgs;
}

/** Does the root, or a mounted root (data-hf-inner-root once bundled), declare `data-requires-webgpu`? */
export function compositionRequiresWebGpu(html: string): boolean {
  for (const tag of scanHtmlOpeningTags(html)) {
    const names = tag.attributes.map((attribute) => attribute.name);
    const isRoot = names.includes("data-composition-id") || names.includes("data-hf-inner-root");
    if (isRoot && names.includes("data-requires-webgpu")) return true;
  }
  return false;
}

/** No usable WebGPU device on this launch; distinct from a browser or navigation failure. */
export class WebGpuUnavailableError extends Error {
  constructor() {
    super(
      "This composition declares data-requires-webgpu, but a usable WebGPU device could not be " +
        "created on this browser launch. Run on a host with a GPU, set " +
        "PRODUCER_ALLOW_SOFTWARE_WEBGPU=true to render it on SwiftShader (slow), or remove " +
        "data-requires-webgpu.",
    );
    this.name = "WebGpuUnavailableError";
  }
}

const WEBGPU_DEVICE_PROBE_TIMEOUT_MS = 10_000;

/**
 * Confirms the already-navigated page can create a device on a hardware WebGPU adapter, or any adapter when
 * the launch runs software WebGPU ({@link usesSoftwareWebGpu}); no-op otherwise.
 * `page` must be on a secure-context origin, or navigator.gpu always reads absent.
 */
export async function assertWebGpuAdapterAvailable(
  page: Page,
  requiresWebGpu: boolean,
  softwareWebGpu = false,
): Promise<void> {
  if (!requiresWebGpu) return;
  // An adapter can exist even when missing driver libraries make device creation fail.
  // Both requests can hang; share one deadline and release late devices as well.
  const hasUsableDevice = await page.evaluate(
    async (timeoutMs, acceptFallback) => {
      if (typeof navigator === "undefined" || !navigator.gpu) return false;
      let expired = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const probe = async () => {
          const adapter = await navigator.gpu.requestAdapter();
          if (!adapter || expired || (!acceptFallback && adapter.info.isFallbackAdapter))
            return false;
          const device = await adapter.requestDevice();
          try {
            return !expired;
          } finally {
            device.destroy();
          }
        };
        return await Promise.race([
          probe(),
          new Promise<false>((resolve) => {
            timer = (globalThis.window?.__HF_VIRTUAL_TIME__?.originalSetTimeout ?? setTimeout)(
              () => {
                expired = true;
                resolve(false);
              },
              timeoutMs,
            );
          }),
        ]);
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    },
    WEBGPU_DEVICE_PROBE_TIMEOUT_MS,
    softwareWebGpu,
  );
  if (!hasUsableDevice) throw new WebGpuUnavailableError();
}

function getBrowserGpuArgs(
  mode: EngineConfig["browserGpuMode"],
  platform: NodeJS.Platform,
): string[] {
  if (mode === "software") {
    // Chrome 120+ deprecated implicit SwiftShader fallback; the explicit
    // path (--use-angle=swiftshader) keeps working but Chrome emits a
    // deprecation warning unless --enable-unsafe-swiftshader is also set.
    // Despite the name, this is exactly the behaviour Chrome had before;
    // the flag exists to make CPU rasterisation an explicit opt-in rather
    // than an implicit fallback for end users on the open web.
    return ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"];
  }

  if (mode === "auto") {
    // Should not reach here — `resolveBrowserGpuMode` collapses "auto" to
    // "software" or "hardware" before args are built. Be defensive: software
    // is the always-safe fallback.
    return ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"];
  }

  switch (platform) {
    case "darwin":
      return ["--use-gl=angle", "--use-angle=metal", "--enable-gpu-rasterization"];
    case "win32":
      return [
        "--use-gl=angle",
        "--use-angle=d3d11",
        "--enable-gpu-rasterization",
        "--force_high_performance_gpu",
      ];
    case "linux":
      // Chrome 131+ headless shell only accepts (gl=angle, angle=gl-egl);
      // the old --use-gl=egl causes the GPU process to exit silently.
      // --ignore-gpu-blocklist: the operator explicitly opted into
      // browserGpuMode="hardware", so trust their driver/GPU choice.
      return [
        "--use-gl=angle",
        "--use-angle=gl-egl",
        "--enable-gpu-rasterization",
        "--ignore-gpu-blocklist",
        "--disable-software-rasterizer",
      ];
    default:
      return ["--enable-gpu-rasterization"];
  }
}
