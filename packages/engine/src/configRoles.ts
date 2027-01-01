import type { EngineConfig } from "./config.js";

/** capture: can change the output on any machine, so it is keyed and sent whole to workers.
 * machine: this machine's own and can change the output, so it is keyed for a local resume but never sent.
 * host: changes neither, so it is neither keyed nor sent. */
export type ConfigRole = "capture" | "machine" | "host";

/** Every engine setting's role; a setting added without one fails the typecheck. */
export const ENGINE_CONFIG_ROLES = {
  fps: "capture",
  quality: "capture",
  format: "capture",
  jpegQuality: "capture",
  browserGpuMode: "capture",
  allowSoftwareWebGpu: "capture",
  forceScreenshot: "capture",
  forceScreenshotExplicitlyOptedOut: "capture",
  windowsBeginFrame: "capture",
  staticFrameDedup: "capture",
  prebakeStaticBlur: "capture",
  videoLayerPassthrough: "capture",
  useDrawElement: "capture",
  enableDrawElementWorkerEncode: "capture",
  useInPageEncode: "capture",
  enablePageSideCompositing: "capture",
  pageSideCompositingAutoDisabled: "capture",
  vp9CpuUsed: "capture",
  vp9Deadline: "capture",
  enableChunkedEncode: "capture",
  chunkSizeFrames: "capture",
  enableStreamingEncode: "capture",
  streamingEncodeMaxDurationSeconds: "capture",
  streamingEncodeDurationCapEnabled: "capture",
  hdr: "capture",
  hdrAutoDetect: "capture",
  captureOverrides: "capture",

  chromePath: "machine",
  expectedChromiumMajor: "machine",
  gpuChoiceFile: "machine",
  disableGpu: "machine",
  hyperframesVersion: "machine",
  lowMemoryMode: "machine",
  runtimeManifestPath: "machine",

  concurrency: "host",
  coresPerWorker: "host",
  minParallelFrames: "host",
  largeRenderThreshold: "host",
  enableBrowserPool: "host",
  browserTimeout: "host",
  protocolTimeout: "host",
  beginFrameFirstFrameDeadlineMs: "host",
  pageUnresponsiveTimeoutMs: "host",
  ffmpegEncodeTimeout: "host",
  ffmpegProcessTimeout: "host",
  ffmpegStreamingTimeout: "host",
  playerReadyTimeout: "host",
  renderReadyTimeout: "host",
  pageNavigationTimeout: "host",
  frameDataUriCacheLimit: "host",
  frameDataUriCacheBytesLimitMb: "host",
  extractCacheDir: "host",
  extractCacheMaxBytes: "host",
  fileNamesInErrors: "host",
  verifyRuntime: "host",
  streamingEncodeAutoDisabledOnWin32Compound: "host",
  allowNoWebGlFallback: "host",
  audioGain: "host",
  debug: "host",
} as const satisfies { readonly [K in keyof EngineConfig]-?: ConfigRole };

type Roles = typeof ENGINE_CONFIG_ROLES;
type CaptureKey = { [K in keyof Roles]: Roles[K] extends "capture" ? K : never }[keyof Roles];

/** The settings a render's output depends on wherever it runs, frozen as the controller resolved them. */
export type CapturePlan = Readonly<Pick<EngineConfig, CaptureKey>>;

/** A setting with no role (one a caller added) is keyed, so the default is the safe side. */
export function isKeyedSetting(key: string): boolean {
  return Reflect.get(ENGINE_CONFIG_ROLES, key) !== "host";
}

const CAPTURE_KEYS = Object.entries(ENGINE_CONFIG_ROLES)
  .filter(([, role]) => role === "capture")
  .map(([key]) => key);

export function capturePlanOf(cfg: EngineConfig): CapturePlan {
  const plan = Object.fromEntries(CAPTURE_KEYS.map((key) => [key, Reflect.get(cfg, key)]));
  return Object.freeze(plan) as CapturePlan;
}

/** A worker's config: every capture setting from the plan, unset ones too; machine and host stay its own. */
export function withCapturePlan(base: EngineConfig, plan: CapturePlan): EngineConfig {
  const capture = Object.fromEntries(CAPTURE_KEYS.map((key) => [key, Reflect.get(plan, key)]));
  return { ...base, ...capture } as EngineConfig;
}
