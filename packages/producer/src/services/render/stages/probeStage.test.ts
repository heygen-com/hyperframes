import { afterAll, describe, expect, it, mock, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RateSpec } from "@hyperframes/core";
import { parseAudioElements, videoAudioId } from "../../../../../engine/src/services/audioMixer.js";
import {
  parseVideoElements,
  parseImageElements,
} from "../../../../../engine/src/services/videoFrameExtractor.js";
import { pageText } from "../../../../../engine/src/utils/withoutFileNames.js";
import { resolveReferencedStart } from "../../../../../engine/src/services/referenceResolver.js";
import { collectRenderMedia } from "../../renderMediaCollector.js";

const workDir = mkdtempSync(join(tmpdir(), "hf-stage-test-"));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));
import { createHash } from "node:crypto";
import { parseHTML } from "linkedom";
import {
  hasAutoStartVideos,
  hasRuntimeMediaChanges,
  hasScriptedAudioVolumeAutomation,
  hasVariableBoundMedia,
  probeHoldFitsCapture,
  probeVideoHold,
  reportedLengthSource,
} from "./probeStage.js";

// ── Mocks for runProbeStage tests ────────────────────────────────────────────
// Capture the cfg passed to createCaptureSession so we can assert it carries
// the correct forceScreenshot value (regression for #1236 — probe was launched
// in beginframe mode even when lowMemoryMode demanded screenshot capture).
const capturedCfgs: unknown[] = [];
const capturedOptions: unknown[] = [];
let mediaPreflightCallCount = 0;
let mediaPreflightError: Error | null = null;
let mediaPreflightSignal: AbortSignal | undefined;
let mediaPreflightComposition: unknown;
let afterMediaPreflight: (() => void) | null = null;
let fileServerCloseCallCount = 0;
let compositionDuration = 5;
let consoleLines: string[] = [];
let browserMediaResults: unknown[] = [];
let browserMediaError: Error | null = null;
let pageEvaluateHandler: ((fn: unknown, ...args: unknown[]) => Promise<unknown>) | null = null;
// Media sizes the mocked FFmpeg probe reports, by resolved path; any other path fails to probe.
const mediaSizes = new Map<string, { width: number; height: number }>();

type MockSession = {
  id: number;
  isInitialized: boolean;
  browserConsoleBuffer: string[];
  page: {
    sessionId: number;
    evaluate: () => Promise<{
      timelineKeys: never[];
      hfDuration: number;
      gsapLoaded: boolean;
      totalDurationMs: number;
      __hf: Record<string, never>;
    }>;
  };
  launchCaptureMode: "beginframe" | "screenshot";
  beginFrameTimeTicks: number;
  beginFrameIntervalMs: number;
};

let initializeSessionCallCount = 0;
let initializeSessionFailUntilAttempt = 0;
let initializeSessionError: Error | null = null;
let createSessionCallCount = 0;
let createSessionFailUntilAttempt = 0;
let createSessionError: Error | null = null;
let closeCaptureSessionCallCount = 0;
let probeBeginFrameAlive = true;
const beginFrameProbeCalls: Array<{
  page: unknown;
  timeoutMs: number;
  frameTimeTicks: number;
  intervalMs: number;
}> = [];
type OnWalked = (done: number, total: number) => void;
let shadowed: string[] = [];
let sampledVideo: string | undefined;
let walkVolumes: (onWalked: OnWalked) => void = () => {};
const createdSessions: MockSession[] = [];
const closedSessions: MockSession[] = [];
const durationProbeSessions: MockSession[] = [];

function resetRetryMocks() {
  initializeSessionCallCount = 0;
  initializeSessionFailUntilAttempt = 0;
  initializeSessionError = null;
  createSessionCallCount = 0;
  createSessionFailUntilAttempt = 0;
  createSessionError = null;
  closeCaptureSessionCallCount = 0;
  probeBeginFrameAlive = true;
  beginFrameProbeCalls.length = 0;
  sampledVideo = undefined;
  shadowed = [];
  walkVolumes = () => {};
  createdSessions.length = 0;
  closedSessions.length = 0;
  durationProbeSessions.length = 0;
  mediaPreflightCallCount = 0;
  mediaPreflightError = null;
  mediaPreflightSignal = undefined;
  mediaPreflightComposition = undefined;
  afterMediaPreflight = null;
  fileServerCloseCallCount = 0;
  browserMediaResults = [];
  compositionDuration = 5;
  consoleLines = [];
  pageEvaluateHandler = null;
  mediaSizes.clear();
}

mock.module("../../assetMediaType.js", () => ({
  preflightCompositionAssetMediaTypes: async (input: {
    signal?: AbortSignal;
    composition?: unknown;
  }) => {
    mediaPreflightCallCount += 1;
    mediaPreflightSignal = input.signal;
    mediaPreflightComposition = input.composition;
    if (mediaPreflightError) throw mediaPreflightError;
    afterMediaPreflight?.();
  },
}));

mock.module("@hyperframes/engine", () => ({
  parseAudioElements,
  parseVideoElements,
  parseImageElements,
  resolveReferencedStart,
  videoAudioId,
  resolveProjectRelativeSrc: (src: string, projectDir: string) => `${projectDir}/${src}`,
  extractMediaMetadata: async (path: string) => {
    const size = mediaSizes.get(path);
    if (!size) throw new Error(`ffprobe failed: ${path}`);
    return size;
  },
  createCaptureSession: async (
    _url: string,
    _dir: string,
    opts: unknown,
    _nullArg: unknown,
    cfg: unknown,
  ) => {
    createSessionCallCount++;
    capturedCfgs.push(cfg);
    capturedOptions.push(opts);
    if (createSessionError && createSessionCallCount <= createSessionFailUntilAttempt) {
      throw createSessionError;
    }
    const sessionId = createSessionCallCount;
    const session: MockSession = {
      id: sessionId,
      isInitialized: false,
      browserConsoleBuffer: [...consoleLines],
      page: {
        sessionId,
        evaluate: async (fn?: unknown, ...args: unknown[]) => {
          if (pageEvaluateHandler) return pageEvaluateHandler(fn, ...args);
          return {
            timelineKeys: [],
            hfDuration: 5,
            gsapLoaded: false,
            totalDurationMs: 5000,
            __hf: {},
          };
        },
      },
      launchCaptureMode: (cfg as { forceScreenshot?: boolean }).forceScreenshot
        ? "screenshot"
        : "beginframe",
      beginFrameTimeTicks: 100,
      beginFrameIntervalMs: 1,
    };
    createdSessions.push(session);
    return session;
  },
  initializeSession: async (session: { isInitialized: boolean }) => {
    initializeSessionCallCount++;
    if (initializeSessionError && initializeSessionCallCount <= initializeSessionFailUntilAttempt) {
      throw initializeSessionError;
    }
    session.isInitialized = true;
  },
  pageText,
  getCompositionDuration: async (session: MockSession) => {
    durationProbeSessions.push(session);
    return compositionDuration;
  },
  getCompositionLengthSource: async () => ({
    from: "media",
    tag: "video",
    src: "/private/customer/Full Source.mp4?token=x",
    trimmed: false,
  }),
  closeCaptureSession: async (session: MockSession) => {
    closeCaptureSessionCallCount++;
    closedSessions.push(session);
  },
  probeBeginFrameLiveness: async (
    page: unknown,
    timeoutMs: number,
    frameTimeTicks: number,
    intervalMs: number,
  ) => {
    beginFrameProbeCalls.push({ page, timeoutMs, frameTimeTicks, intervalMs });
    return probeBeginFrameAlive;
  },
  // Mirror of the real engine classifier. Canonical tests + pattern list
  // live in frameCapture-transientErrors.test.ts — update both if patterns change.
  isMemoryExhaustionError: (error: unknown) =>
    /^out of memory\.?$/i.test(error instanceof Error ? error.message.trim() : ""),
  isTransientBrowserError: (error: unknown) => {
    const msg = error instanceof Error ? error.message : String(error);
    if (/Composition has zero duration[\s\S]*Runtime ready: false/.test(msg)) return true;
    return /Navigating frame was detached|Target closed|Session closed|browser has disconnected|Page crashed|Execution context was destroyed|Cannot find context with specified id|Failed to launch the browser process|Navigation timeout of \d+ ms exceeded|ECONNREFUSED/i.test(
      msg,
    );
  },
}));

mock.module("../../fileServer.js", () => ({
  createFileServer: async () => ({
    url: "http://127.0.0.1:0",
    port: 0,
    close: () => {
      fileServerCloseCallCount += 1;
    },
    addPreHeadScript: () => {},
  }),
  closeFileServerSafely: (fileServer: { close: () => void }) => fileServer.close(),
  VIRTUAL_TIME_SHIM: "",
}));

mock.module("../../htmlCompiler.js", () => ({
  discoverMediaFromBrowser: async () => {
    if (browserMediaError) throw browserMediaError;
    return browserMediaResults;
  },
  discoverAudioVolumeAutomationFromTimeline: async (
    _page: unknown,
    targets: { id: string }[],
    _duration: unknown,
    _fps: unknown,
    onWalked: OnWalked,
    mutedIds: string[],
  ) => {
    shadowed = mutedIds;
    walkVolumes(onWalked);
    return sampledVideo
      ? targets
          .filter((t) => t.id === sampledVideo)
          .map(({ id }) => ({ id, keyframes: [{ time: 1, volume: 0 }] }))
      : [];
  },
  discoverVideoVisibilityFromTimeline: async () => [],
  recompileWithResolutions: async (c: unknown) => c,
  resolveCompositionDurations: async () => [],
}));

const notedStaticDedupActivity: object[] = [];
mock.module("../shared.js", () => ({
  noteCaptureActivity: (job: object) => notedStaticDedupActivity.push(job),
  reportFilmWalkProgress: () => {},
  BROWSER_MEDIA_EPSILON: 0.0001,
  projectBrowserEndToCompositionTimeline: (
    existingStart: number,
    browserStart: number,
    browserEnd: number,
  ) => browserEnd + (existingStart - browserStart),
  resolveBrowserMediaEnd: (_start: number, end: number, duration: number) =>
    Number.isFinite(duration) && duration > 0 ? _start + duration : end,
  writeCompiledArtifacts: () => {},
}));

function makeProbeInput(overrides: {
  cfgForceScreenshot?: boolean;
  stageForceScreenshot?: boolean;
}) {
  const cfg = {
    forceScreenshot: overrides.cfgForceScreenshot ?? false,
    lowMemoryMode: false,
    // Minimal EngineConfig fields consumed by probeStage
    fps: 30,
    quality: "standard",
    format: "jpeg",
    jpegQuality: 80,
    concurrency: "auto",
    coresPerWorker: 2.5,
    minParallelFrames: 120,
    largeRenderThreshold: 1000,
    disableGpu: false,
    browserGpuMode: "software",
    enableBrowserPool: false,
    browserTimeout: 120_000,
    protocolTimeout: 300_000,
    enableChunkedEncode: false,
    chunkSizeFrames: 360,
    enableStreamingEncode: false,
    streamingEncodeMaxDurationSeconds: 240,
    ffmpegEncodeTimeout: 600_000,
    ffmpegProcessTimeout: 300_000,
    ffmpegStreamingTimeout: 600_000,
    hdr: false,
    hdrAutoDetect: true,
    audioGain: 1,
    frameDataUriCacheLimit: 256,
    frameDataUriCacheBytesLimitMb: 1500,
    playerReadyTimeout: 45_000,
    renderReadyTimeout: 15_000,
    verifyRuntime: true,
    debug: false,
  };

  return {
    projectDir: workDir,
    workDir: workDir,
    job: {
      id: "probe-test",
      config: { fps: { num: 30, den: 1 }, quality: "standard" },
      status: "queued",
      progress: 0,
      currentStage: "Probe",
      createdAt: new Date(0),
      duration: 0,
    },
    // composition.duration = 0 forces needsBrowser = true, triggering
    // the createCaptureSession call we want to inspect.
    composition: {
      duration: 0,
      videos: [],
      audios: [],
      images: [],
      width: 1920,
      height: 1080,
    },
    compiled: {
      html: "<html><body><div class='clip' data-duration='5'></div></body></html>",
      subCompositions: new Map(),
      videos: [],
      audios: [],
      images: [],
      droppedMediaIds: new Set<string>(),
      unresolvedCompositions: [],
      externalAssets: new Map(),
      width: 1920,
      height: 1080,
      staticDuration: 5,
      renderModeHints: { recommendScreenshot: false, reasons: [] },
      hasShaderTransitions: false,
    },
    cfg,
    // This is the value the orchestrator/planner threads in after the
    // low-memory bump (or any other forceScreenshot override).
    forceScreenshot: overrides.stageForceScreenshot ?? false,
    width: 1920,
    height: 1080,
    needsAlpha: false,
    deviceScaleFactor: 1,
    log: {
      error: () => {},
      warn: () => {},
      info: () => {},
      debug: () => {},
    },
    assertNotAborted: () => {},
    abortSignal: undefined as AbortSignal | undefined,
  };
}

describe("hasScriptedAudioVolumeAutomation", () => {
  it("ignores non-script volume text", () => {
    expect(
      hasScriptedAudioVolumeAutomation(
        `<style>.volume-control { opacity: 1; }</style><script>const level = 1;</script>`,
        1,
      ),
    ).toBe(false);
  });

  it("detects direct media volume writes", () => {
    expect(hasScriptedAudioVolumeAutomation(`<script>audio.volume = 0.5;</script>`, 1)).toBe(true);
  });

  it("detects GSAP volume tweens", () => {
    expect(
      hasScriptedAudioVolumeAutomation(`<script>gsap.to(audio, { volume: 1 });</script>`, 1),
    ).toBe(true);
  });

  it("parses script tags with whitespace before the closing bracket", () => {
    expect(hasScriptedAudioVolumeAutomation(`<script>audio.volume = 0.5;</script >`, 1)).toBe(true);
  });

  it("requires audio metadata", () => {
    expect(
      hasScriptedAudioVolumeAutomation(`<script>gsap.to(audio, { volume: 1 });</script>`, 0),
    ).toBe(false);
  });
});

describe("a film with no length", () => {
  // fails without the fix: the page's lines went into the error with their addresses.
  it.each([
    [true, "http://localhost:1/js/scene.js:12:5"],
    [false, "http://localhost:1/….js:12:5"],
  ])("with file names in errors %s, its error shows %s", async (fileNamesInErrors, shown) => {
    resetRetryMocks();
    compositionDuration = 0;
    consoleLines = ["[Browser:PAGEERROR] no scene at http://localhost:1/js/scene.js:12:5"];
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    const cfg = { ...input.cfg, fileNamesInErrors };
    await expect(runProbeStage({ ...input, cfg })).rejects.toThrow(
      `Browser: [Browser:PAGEERROR] no scene at ${shown}`,
    );
  });
});

describe("hasAutoStartVideos", () => {
  it("detects a real auto-start video element", () => {
    expect(hasAutoStartVideos(`<video src="a.mp4" data-hf-auto-start="">`)).toBe(true);
  });

  it("ignores the attribute mentioned in a comment (issue #1938)", () => {
    expect(hasAutoStartVideos(`<!-- videos get data-hf-auto-start injected --><p>hi</p>`)).toBe(
      false,
    );
  });

  it("ignores the attribute in prose text", () => {
    expect(hasAutoStartVideos(`<p>the data-hf-auto-start sentinel</p>`)).toBe(false);
  });

  it("returns false when there is no media", () => {
    expect(hasAutoStartVideos(`<div class="clip"></div>`)).toBe(false);
  });
});

describe("hasVariableBoundMedia", () => {
  it("requires a browser probe when an audio src is overridden by render variables", () => {
    const html = `<audio id="voice" src="fallback.wav" data-var-src="voice_src"></audio>`;

    expect(hasVariableBoundMedia(html, { voice_src: "row-02.wav" })).toBe(true);
  });

  it("ignores unrelated overrides and probes image-bound sources", () => {
    const audio = `<audio src="fallback.wav" data-var-src="voice_src"></audio>`;
    const image = `<img src="fallback.png" data-var-src="hero_src" />`;

    expect(hasVariableBoundMedia(audio, { title: "Row 02" })).toBe(false);
    expect(hasVariableBoundMedia(image, { hero_src: "row-02.png" })).toBe(true);
  });

  it("requires a browser probe when the mount sets the variable, with no render variables", () => {
    const mount = (values: string) =>
      `<div data-composition-id="clip" data-variable-values='${values}'>` +
      `<video id="v" src="placeholder.mp4" data-var-src="src"></video></div>`;

    expect(hasVariableBoundMedia(mount('{"src":"clip.mp4"}'), undefined)).toBe(true);
    expect(hasVariableBoundMedia(mount('{"title":"Row 02"}'), undefined)).toBe(false);
  });

  it("requires a browser probe when the variable has a declared default", () => {
    const declared = `<html data-composition-variables='[{"id":"src","type":"string","default":"clip.mp4"}]'><body>`;
    const video = `<video id="v" src="placeholder.mp4" data-var-src="src"></video>`;

    expect(hasVariableBoundMedia(`${declared}${video}</body></html>`, undefined)).toBe(true);
  });

  it("requires a browser probe when an inlined sub-composition declared the default", () => {
    // Inlining drops a full-document sub-composition's <html data-composition-variables> and the
    // inner root's data-composition-id; the compiled table, keyed by the host, keeps the merged value.
    const mount =
      `<div data-composition-id="card" data-composition-file="compositions/card.html">` +
      `<div data-hf-inner-root="true"><video id="v" src="placeholder.mp4" data-var-src="src"></video></div>` +
      `</div>`;
    const html = `<html><body>${mount}</body></html>`;

    expect(hasVariableBoundMedia(html, undefined, { card: { src: "clip.mp4" } })).toBe(true);
    expect(hasVariableBoundMedia(html, undefined, { card: { other: "clip.mp4" } })).toBe(false);
    expect(hasVariableBoundMedia(html, undefined, {})).toBe(false);
  });

  it("matches a repeated mount through the host's runtime composition id", () => {
    const mount =
      `<div data-composition-id="card__hf2" data-hf-original-composition-id="card">` +
      `<div data-hf-inner-root="true"><video id="v" src="placeholder.mp4" data-var-src="src"></video></div>` +
      `</div>`;

    expect(
      hasVariableBoundMedia(`<html><body>${mount}</body></html>`, undefined, {
        card__hf1: { src: "a.mp4" },
        card__hf2: { src: "b.mp4" },
      }),
    ).toBe(true);
  });

  it("lets the nearest scope's table entry answer alone, like the runtime", () => {
    const nested =
      `<div data-composition-id="outer"><div data-composition-id="inner">` +
      `<video id="v" src="placeholder.mp4" data-var-src="src"></video></div></div>`;
    const html = `<html><body>${nested}</body></html>`;

    expect(
      hasVariableBoundMedia(html, undefined, { outer: { src: "a.mp4" }, inner: { title: "x" } }),
    ).toBe(false);
    expect(hasVariableBoundMedia(html, undefined, { outer: { src: "a.mp4" } })).toBe(false);
    expect(hasVariableBoundMedia(html, undefined, { inner: { src: "b.mp4" } })).toBe(true);
  });
});

describe("hasVariableBoundMedia — page size", () => {
  it("parses a large variables attribute once, not once per bound element", () => {
    const values = JSON.stringify(
      Object.fromEntries(Array.from({ length: 1_000 }, (_, i) => [`k${i}`, "v"])),
    );
    const images = `<img src="a.png" data-var-src="missing">`.repeat(2_000);
    const html = `<html><body><div data-variable-values='${values}'>${images}</div></body></html>`;
    const parse = spyOn(JSON, "parse");
    try {
      expect(hasVariableBoundMedia(html, undefined)).toBe(false);
      expect(parse.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      parse.mockRestore();
    }
  });

  it("takes the conservative answer when the ancestor walks run past their budget", () => {
    const depth = 600;
    const images = `<img src="a.png" data-var-src="missing">`.repeat(2_000);
    const html = `<html><body>${"<div>".repeat(depth)}${images}${"</div>".repeat(depth)}</body></html>`;

    expect(hasVariableBoundMedia(html, undefined)).toBe(true);
  });
});

describe("hasRuntimeMediaChanges", () => {
  const page = (body: string, script: string) =>
    `<html><body>${body}<script>${script}</script></body></html>`;

  it("finds a source write aimed at a video by id or by selector", () => {
    const video = `<div class="scene"><video id="clip" src="a.mp4"></video></div>`;
    expect(
      hasRuntimeMediaChanges(page(video, `document.getElementById("clip").src = "b.mp4";`)),
    ).toBe(true);
    expect(
      hasRuntimeMediaChanges(page(video, `document.querySelector(".scene video").src = "b.mp4";`)),
    ).toBe(true);
    expect(
      hasRuntimeMediaChanges(
        page(
          `<video><source id="s" src="a.mp4"></video>`,
          `document.getElementById("s").src = "b";`,
        ),
      ),
    ).toBe(true);
  });

  // fails without the fix: a write through a loop variable named no element, so the render kept the authored clip
  // while preview and snapshot showed the script's.
  it("probes a page with media when a source write's target can't be traced", () => {
    const video = `<video data-clip src="red.mp4"></video>`;
    const loop = `document.querySelectorAll("[data-clip]").forEach((el) => { el.src = "blue.mp4"; });`;
    expect(hasRuntimeMediaChanges(page(video, loop))).toBe(true);
    const listed = `for (const el of document.getElementsByTagName("video")) el.setAttribute("src", "b.mp4");`;
    expect(hasRuntimeMediaChanges(page(video, listed))).toBe(true);
    expect(hasRuntimeMediaChanges(page(`<img data-clip src="a.png">`, loop))).toBe(false);
    const images = `const still = new Image(); still.src = "a.png";
      const icon = document.createElement("img"); icon.setAttribute("src", "b.png");`;
    expect(hasRuntimeMediaChanges(page(video, images))).toBe(false);
  });

  it("ignores source writes aimed at other elements", () => {
    const body = `<img id="poster" class="still" src="a.png"><video id="clip" src="a.mp4"></video>`;
    const script = `document.getElementById("poster").src = "b.png";
      document.querySelector(".still").setAttribute("src", "c.png");`;
    expect(hasRuntimeMediaChanges(page(body, script))).toBe(false);
    const malformed = `document.querySelector("[[bad").src = "d.png";`;
    expect(hasRuntimeMediaChanges(page(body, malformed))).toBe(true);
    expect(
      hasRuntimeMediaChanges(page(`<img id="clip">`, `document.getElementById("clip").src = "b";`)),
    ).toBe(false);
  });

  it("answers id writes from one index, with no document lookup per write", () => {
    const count = 2_000;
    const divs = Array.from({ length: count }, (_, i) => `<div id="d${i}"></div>`);
    const writes = Array.from(
      { length: count },
      (_, i) => `document.getElementById("n${i}").src = "x";`,
    );
    const html = page(`${divs.join("")}<video id="clip" src="a.mp4"></video>`, writes.join("\n"));
    const lookups = documentLookupSpies();
    try {
      expect(hasRuntimeMediaChanges(html)).toBe(false);
      expect(lookups.getElementById.mock.calls.length).toBe(0);
      expect(lookups.querySelectorAll.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      lookups.restore();
    }
  });

  it("finds a source write on a page written without the html, head or body tags", () => {
    const html =
      `<!doctype html><head><script>document.getElementById("clip").src = "b.mp4";</script></head>` +
      `<body><video id="clip" src="a.mp4"></video></body>`;
    expect(hasRuntimeMediaChanges(html)).toBe(true);
  });

  it("lets the browser probe decide when there are too many selectors to check", () => {
    const videos = `<video src="a.mp4"></video>`.repeat(50);
    const writes = Array.from(
      { length: 8_000 },
      (_, i) => `document.querySelector(".q${i}").src = "x";`,
    );
    expect(hasRuntimeMediaChanges(page(videos, writes.join("\n")))).toBe(true);
  });

  it("lets the browser probe decide a long selector against many media elements", () => {
    const videos = `<video src="a.mp4"></video>`.repeat(100);
    const selector = `${".nope > ".repeat(2_000)}video`;
    const script = `document.querySelector(${JSON.stringify(selector)}).src = "x";`;
    expect(hasRuntimeMediaChanges(page(videos, script))).toBe(true);
    expect(hasRuntimeMediaChanges(page(`<video></video>`, script))).toBe(false);
  });

  it("lets the browser probe decide a selector with a sibling combinator", () => {
    const script = `document.querySelector(".nope ~ .none").src = "x";`;
    expect(hasRuntimeMediaChanges(page(`<video src="a.mp4"></video>`, script))).toBe(true);
  });

  it("still checks tag, class, attribute and child selectors without the browser", () => {
    const body = `<div class="scene" data-x="a,b"><p><video src="a.mp4"></video></p></div>`;
    const write = (selector: string) =>
      page(body, `document.querySelector(${JSON.stringify(selector)}).src = "x";`);
    const matches = elementMatchesSpy();
    try {
      expect(hasRuntimeMediaChanges(write(".scene > p > video"))).toBe(true);
      expect(hasRuntimeMediaChanges(write('[data-x="a,b"] video'))).toBe(true);
      expect(hasRuntimeMediaChanges(write(".other video, div > video"))).toBe(false);
      expect(matches.mock.calls.length).toBe(3);
    } finally {
      matches.mockRestore();
    }
  });

  it("leaves page-walking selectors on a deep page to the browser without matching them", () => {
    const depth = 5_000;
    const body = `${"<div class='d'>".repeat(depth)}<video src="a.mp4"></video>${"</div>".repeat(depth)}`;
    const selectors = [
      ".d:has(.none) video",
      "div:not(.none) video",
      ":nth-child(1) video",
      "p:contains(x)",
      ".d .d .d video",
      "div video audio",
    ];
    const matches = elementMatchesSpy();
    try {
      for (const selector of selectors) {
        const writes = Array.from(
          { length: 500 },
          (_, i) => `document.querySelector(${JSON.stringify(`${selector}.n${i}`)}).src = "x";`,
        );
        expect(hasRuntimeMediaChanges(page(body, writes.join("\n")))).toBe(true);
      }
      expect(matches).not.toHaveBeenCalled();
    } finally {
      matches.mockRestore();
    }
  });

  it("charges each check for the media's ancestors and their attributes", () => {
    const wide = `<div data-x="${"x".repeat(400_000)}">`;
    const writes = Array.from(
      { length: 2_000 },
      (_, i) => `document.querySelector(".q${i} video").src = "x";`,
    );
    const deep = `${"<div>".repeat(20_000)}<video src="a.mp4"></video>${"</div>".repeat(20_000)}`;
    const matches = elementMatchesSpy();
    try {
      expect(hasRuntimeMediaChanges(page(`${wide}<video></video></div>`, writes.join("\n")))).toBe(
        true,
      );
      expect(hasRuntimeMediaChanges(page(deep, writes.join("\n")))).toBe(true);
      expect(matches).not.toHaveBeenCalled();
    } finally {
      matches.mockRestore();
    }
  });

  it("charges a long selector's whole text against every media element", () => {
    const videos = `<div data-x="a"><video src="a.mp4"></video></div>`.repeat(100);
    const longValue = `[data-x="${"y".repeat(20_000)}"] video`;
    const longGap = `div${" ".repeat(20_000)}video`;
    const matches = elementMatchesSpy();
    try {
      for (const selector of [longValue, longGap]) {
        const script = `document.querySelector(${JSON.stringify(selector)}).src = "x";`;
        expect(hasRuntimeMediaChanges(page(videos, script))).toBe(true);
      }
      expect(matches).not.toHaveBeenCalled();
    } finally {
      matches.mockRestore();
    }
  });

  it("charges each simple test in a compound for the attribute text it reads", () => {
    const video = `<video data-x="${"v".repeat(1_000)}" src="a.mp4"></video>`;
    const selector = `video${"[data-x]".repeat(2_000)}`;
    const script = `document.querySelector(${JSON.stringify(selector)}).src = "x";`;
    const matches = elementMatchesSpy();
    try {
      expect(hasRuntimeMediaChanges(page(video, script))).toBe(true);
      expect(matches).not.toHaveBeenCalled();
    } finally {
      matches.mockRestore();
    }
  });

  it("reads no attribute text when every write targets an id", () => {
    let proto = Object.getPrototypeOf(parseHTML("<p></p>").document.querySelector("p"));
    while (proto && !Object.getOwnPropertyDescriptor(proto, "attributes")) {
      proto = Object.getPrototypeOf(proto);
    }
    const original = Object.getOwnPropertyDescriptor(proto, "attributes")!;
    let reads = 0;
    Object.defineProperty(proto, "attributes", {
      ...original,
      get(this: Element) {
        reads += 1;
        return original.get!.call(this);
      },
    });
    try {
      const body = `<div data-x="a"><video id="clip" src="a.mp4"></video></div>`;
      expect(hasRuntimeMediaChanges(page(body, `document.getElementById("x").src = "b";`))).toBe(
        false,
      );
      expect(reads).toBe(0);
    } finally {
      Object.defineProperty(proto, "attributes", original);
    }
  });
});

/** Spies on linkedom's `Element.matches`, wherever on the prototype chain it lives. */
function elementMatchesSpy() {
  let proto = Object.getPrototypeOf(parseHTML("<p></p>").document.querySelector("p"));
  while (proto && !Object.hasOwn(proto, "matches")) proto = Object.getPrototypeOf(proto);
  return spyOn(proto as Element, "matches");
}

/** Spies on the linkedom document's own lookups, wherever on its prototype chain they live. */
function documentLookupSpies() {
  const owner = (name: string): object => {
    for (
      let proto = Object.getPrototypeOf(parseHTML("<html></html>").document);
      proto;
      proto = Object.getPrototypeOf(proto)
    ) {
      if (Object.hasOwn(proto, name)) return proto;
    }
    throw new Error(`no ${name} on the document`);
  };
  const getElementById = spyOn(owner("getElementById") as Document, "getElementById");
  const querySelectorAll = spyOn(owner("querySelectorAll") as Document, "querySelectorAll");
  return {
    getElementById,
    querySelectorAll,
    restore() {
      getElementById.mockRestore();
      querySelectorAll.mockRestore();
    },
  };
}

describe("runProbeStage — forceScreenshot threading", () => {
  it("runs media-type preflight after the browser-reconciliation phase", async () => {
    mediaPreflightCallCount = 0;
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.composition.duration = 5;
    input.compiled.html = "<div>static</div>";

    await runProbeStage(input);

    expect(mediaPreflightCallCount).toBe(1);
  });

  it("reconciles a sub-composition image without losing its parent timeline offset", async () => {
    resetRetryMocks();
    browserMediaResults = [
      {
        id: "hero",
        tagName: "image",
        src: "runtime-video.asset",
        start: 0,
        end: 2,
        duration: 2,
        mediaStart: 0,
        loop: false,
        hasAudio: false,
        volume: 1,
        muted: false,
      },
    ];
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.composition.duration = 5;
    input.composition.images.push({ id: "hero", src: "fallback.png", start: 4, end: 6 });
    input.compiled.html =
      '<img id="hero" src="fallback.png" data-var-src="hero_src" data-start="0" data-end="2">';
    input.job.config.variables = { hero_src: "runtime-video.asset" };

    await runProbeStage(input);

    expect(input.composition.images[0]?.src).toBe("runtime-video.asset");
    expect(input.composition.images[0]?.start).toBe(4);
    expect(input.composition.images[0]?.end).toBe(6);
    expect(mediaPreflightComposition).toBe(input.composition);
  });

  it.each([
    'clip.setAttribute("muted", "")',
    "clip.muted = true",
    "Object.assign(clip, { muted: true })",
    'clip["muted"] = true',
    'clip.toggleAttribute("muted", true)',
  ])("takes the compiled video track out of a timed film after %s", async (script) => {
    resetRetryMocks();
    const input = makeProbeInput({});
    input.compiled.html = `<video id="clip" src="clip.mp4" data-start="0" data-duration="5" data-has-audio="true"></video>
      <audio id="clip-audio" src="bed.wav" data-start="0" data-duration="5"></audio>
      <script>const clip = document.getElementById("clip"); ${script};</script>`;
    const media = collectRenderMedia(input.compiled.html);
    Object.assign(input.composition, media, { duration: 5 });
    expect(input.composition.audios).toHaveLength(2);
    browserMediaResults = [
      { ...media.videos[0], tagName: "video", duration: 5, muted: true },
      { id: "alwaysSilent", tagName: "video", muted: true },
    ];
    const { runProbeStage } = await import("./probeStage.js");
    await runProbeStage(input);
    expect(input.composition.audios.map((track) => track.src)).toEqual(["bed.wav"]);
    expect(input.composition.videos[0]?.hasAudio).toBe(false);
    expect(shadowed).toEqual(["clip"]);
  });

  it("keeps the video's fade off a separate audio with the same track name", async () => {
    resetRetryMocks();
    const input = makeProbeInput({});
    input.compiled.html = `<video id="clip" src="clip.mp4" data-start="0" data-duration="5" data-has-audio="true"></video>
      <audio id="clip-audio" src="bed.wav" data-start="0" data-duration="5"></audio>
      <script>clip.volume=0</script>`;
    Object.assign(input.composition, collectRenderMedia(input.compiled.html), { duration: 5 });
    sampledVideo = "clip";
    const { runProbeStage } = await import("./probeStage.js");
    await runProbeStage(input);
    expect(input.composition.audios.map((track) => [track.src, track.volumeKeyframes])).toEqual([
      ["bed.wav", undefined],
      ["clip.mp4", [{ time: 1, volume: 0 }]],
    ]);
  });

  it.each([0, 0.25, 1])("keeps volume %s on an inserted video after extraction", async (volume) => {
    resetRetryMocks();
    const input = makeProbeInput({});
    input.compiled.html = '<script>document.createElement("video")</script>';
    input.composition.duration = 5;
    browserMediaResults = [
      {
        id: "clip",
        src: "clip.mp4",
        tagName: "video",
        hasAudio: true,
        start: 0,
        end: 5,
        mediaStart: 0,
        duration: 5,
        loop: false,
        muted: false,
        volume,
      },
    ];
    const { runProbeStage } = await import("./probeStage.js");
    const { appendAutoDetectedVideoAudio } = await import("./extractVideosStage.js");
    await runProbeStage(input);
    appendAutoDetectedVideoAudio(input.composition, [
      { videoId: "clip", metadata: { hasAudio: true } },
    ]);
    expect(input.composition.audios.map((track) => track.volume)).toEqual([volume]);
  });

  it("preserves browser-discovered loops on audio and audible video tracks", async () => {
    resetRetryMocks();
    const timing = {
      start: 0,
      end: 5,
      duration: 5,
      mediaStart: 0,
      loop: true,
      volume: 1,
      muted: false,
    };
    browserMediaResults = [
      { id: "existing", tagName: "audio", src: "tone.wav", hasAudio: false, ...timing },
      { id: "inserted", tagName: "audio", src: "other.wav", hasAudio: false, ...timing },
      { id: "muted", tagName: "audio", src: "muted.wav", hasAudio: false, ...timing, muted: true },
      { id: "clip", tagName: "video", src: "clip.mp4", hasAudio: true, ...timing },
    ];
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.compiled.html = '<script>new Audio("other.wav")</script>';
    input.composition.duration = 5;
    input.composition.audios.push(
      { id: "existing", src: "tone.wav", start: 0, end: 5, mediaStart: 0, layer: 0, type: "audio" },
      {
        id: "clip-audio",
        src: "clip.mp4",
        start: 0,
        end: 5,
        mediaStart: 0,
        layer: 0,
        type: "video",
      },
    );
    input.composition.videos.push({
      id: "clip",
      src: "clip.mp4",
      start: 0,
      end: 5,
      mediaStart: 0,
      loop: false,
      hasAudio: true,
    });
    await runProbeStage(input);
    expect(input.composition.audios.map((audio) => ({ id: audio.id, loop: audio.loop }))).toEqual([
      { id: "existing", loop: true },
      { id: "clip-audio", loop: true },
      { id: "inserted", loop: true },
    ]);
  });

  // Scene in-point 5 and clip trim 1: the collector starts picture and sound at source 6.
  const runtimeRates = [
    1.5,
    {
      target: "rate",
      points: [
        { t: 0, v: 1 },
        { t: 3, v: 2 },
      ],
    } satisfies RateSpec,
  ];
  it.each(
    runtimeRates.flatMap((playbackRate) => [
      { tagName: "video", existing: false, playbackRate },
      { tagName: "audio", existing: false, playbackRate },
      { tagName: "video", existing: true, playbackRate },
      { tagName: "audio", existing: true, playbackRate },
    ]),
  )(
    "retains a runtime $tagName rate (existing: $existing, rate: $playbackRate)",
    async ({ tagName, existing, playbackRate }) => {
      resetRetryMocks();
      browserMediaResults = [
        {
          id: "clip",
          tagName,
          src: "clip.mp4",
          start: 0,
          end: 3,
          duration: 3,
          mediaStart: 0.5,
          playbackRate,
          loop: false,
          hasAudio: true,
          volume: 1,
          muted: false,
        },
      ];
      const { runProbeStage } = await import("./probeStage.js");
      const input = makeProbeInput({});
      const clip = {
        id: "clip",
        src: "clip.mp4",
        start: 0,
        end: 3,
        mediaStart: 0.5,
        playbackRate: 1,
      };
      if (existing && tagName === "video") {
        input.composition.videos.push({ ...clip, loop: false, hasAudio: true });
        input.composition.audios.push({ ...clip, id: "clip-audio", layer: 0, type: "video" });
      }
      if (existing && tagName === "audio") {
        input.composition.audios.push({ ...clip, layer: 0, type: "audio" });
      }

      await runProbeStage(input);

      const media = tagName === "video" ? input.composition.videos : input.composition.audios;
      expect(media[0]).toMatchObject({ playbackRate, mediaStart: 0.5 });
      if (existing && tagName === "video") {
        expect(input.composition.audios[0]).toMatchObject({ playbackRate, mediaStart: 0.5 });
      }
    },
  );

  it.each([
    { tagName: "video", pageStart: 1, expected: 3 },
    { tagName: "video", pageStart: 3, expected: 5 },
    { tagName: "audio", pageStart: 1, expected: 3 },
    { tagName: "audio", pageStart: 3, expected: 5 },
  ])(
    "applies a scene trim when adopting a runtime $tagName lane (page start $pageStart)",
    async ({ tagName, pageStart, expected }) => {
      resetRetryMocks();
      const playbackRate = {
        target: "rate",
        points: [
          { t: 0, v: 1 },
          { t: 2, v: 1 },
          { t: 4, v: 2 },
        ],
      } satisfies RateSpec;
      browserMediaResults = [
        {
          id: "clip",
          tagName,
          src: "clip.mp4",
          start: 0,
          end: 5,
          duration: 5,
          mediaStart: pageStart,
          playbackRate,
          loop: false,
          hasAudio: true,
          volume: 1,
          muted: false,
        },
      ];
      const { runProbeStage } = await import("./probeStage.js");
      const input = makeProbeInput({});
      input.compiled.html = `<div data-composition-id="scene" data-start="5" data-duration="3" data-playback-start="2">
        <${tagName} id="clip" src="clip.mp4" data-start="0" data-duration="5" data-playback-start="1" data-playback-rate="2" data-has-audio="true"></${tagName}>
      </div>`;
      const collected = collectRenderMedia(input.compiled.html);
      input.composition.videos = collected.videos;
      input.composition.audios = collected.audios;
      const before = tagName === "video" ? collected.videos : collected.audios;
      expect(before[0]).toMatchObject({ start: 5, end: 8, mediaStart: 5, playbackRate: 2 });

      await runProbeStage(input);

      const shiftedRate = {
        target: "rate",
        points: [
          { t: 0, v: 1 },
          { t: 2, v: 2 },
        ],
      };
      const media = tagName === "video" ? input.composition.videos : input.composition.audios;
      expect(media[0]).toMatchObject({
        start: 5,
        end: 8,
        mediaStart: expected,
        playbackRate: shiftedRate,
      });
      if (tagName === "video") {
        expect(input.composition.audios[0]).toMatchObject({
          mediaStart: expected,
          playbackRate: shiftedRate,
        });
      }
    },
  );

  it.each(
    runtimeRates.flatMap((playbackRate) => [
      { tagName: "video", playbackRate },
      { tagName: "audio", playbackRate },
    ]),
  )(
    "preserves a collected $tagName speed ramp during reconciliation (browser rate: $playbackRate)",
    async ({ tagName, playbackRate }) => {
      resetRetryMocks();
      browserMediaResults = [
        {
          id: "clip",
          tagName,
          src: "clip.mp4",
          start: 0,
          end: 5,
          duration: 5,
          mediaStart: 1,
          playbackRate,
          loop: false,
          hasAudio: true,
          volume: 1,
          muted: false,
        },
      ];
      const { runProbeStage } = await import("./probeStage.js");
      const input = makeProbeInput({});
      const authoredRate = {
        target: "rate",
        points: [
          { t: 0, v: 1 },
          { t: 2, v: 1 },
          { t: 4, v: 2 },
        ],
      } satisfies RateSpec;
      input.compiled.html = `<div data-composition-id="scene" data-start="5" data-duration="3" data-playback-start="2">
        <${tagName} id="clip" src="clip.mp4" data-start="0" data-duration="5" data-playback-start="1" data-has-audio="true" data-automation='${JSON.stringify({ version: 1, lanes: [authoredRate] })}'></${tagName}>
      </div>`;
      const collected = collectRenderMedia(input.compiled.html);
      input.composition.videos = collected.videos;
      input.composition.audios = collected.audios;
      const before = structuredClone({ videos: collected.videos, audios: collected.audios });
      const media = tagName === "video" ? collected.videos : collected.audios;
      expect(media[0]).toMatchObject({ mediaStart: 3 });

      await runProbeStage(input);

      expect(input.composition.videos).toEqual(before.videos);
      expect(input.composition.audios).toEqual(before.audios);
    },
  );

  it.each([
    { pageStart: 1, expected: 6 },
    { pageStart: 3, expected: 8 },
  ])(
    "keeps a trimmed clip's picture and sound together inside a trimmed scene (page start $pageStart)",
    async ({ pageStart, expected }) => {
      resetRetryMocks();
      browserMediaResults = [
        {
          id: "a",
          tagName: "video",
          src: "a.mp4",
          start: 0,
          end: 18,
          duration: 18,
          mediaStart: pageStart,
          loop: false,
          hasAudio: true,
          volume: 1,
          muted: false,
        },
      ];
      const { runProbeStage } = await import("./probeStage.js");
      const input = makeProbeInput({});
      const window = { src: "a.mp4", start: 0, end: 6, mediaStart: 6 };
      input.composition.videos.push({ id: "a", ...window, loop: false, hasAudio: true });
      input.composition.audios.push({ id: "a-audio", ...window, layer: 0, type: "video" });
      input.compiled.html = `<div data-composition-id="scene" data-start="0" data-duration="6" data-playback-start="5">
        <video id="a" src="a.mp4" data-start="0" data-duration="18" data-playback-start="1" data-has-audio="true"></video>
      </div>`;

      await runProbeStage(input);

      expect(input.composition.videos[0]?.mediaStart).toBe(expected);
      expect(input.composition.audios[0]?.mediaStart).toBe(expected);
    },
  );

  it("closes its browser and file server when cancelled half way through a walk over the film", async () => {
    resetRetryMocks();
    let cancelled = false;
    let walked = 0;
    walkVolumes = (onWalked) => {
      for (; walked < 10; walked++) {
        cancelled = walked === 5;
        onWalked(walked, 10);
      }
    };
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.composition.audios.push({
      id: "music",
      src: "music.m4a",
      start: 0,
      end: 5,
      mediaStart: 0,
      layer: 0,
      type: "audio",
    });
    input.assertNotAborted = () => {
      if (cancelled) throw new Error("render_cancelled");
    };

    await expect(runProbeStage(input)).rejects.toThrow("render_cancelled");

    expect(walked).toBe(5);
    expect(createdSessions.length).toBe(1);
    expect(closedSessions).toEqual(createdSessions);
    expect(fileServerCloseCallCount).toBe(1);
  });

  it("does not add back clips the collector dropped", async () => {
    resetRetryMocks();
    const common = { start: 1, end: 4, duration: 3, mediaStart: 0, volume: 1, muted: false };
    browserMediaResults = [
      { ...common, id: "early", tagName: "audio", src: "early.m4a" },
      { ...common, id: "early__hf2", tagName: "audio", src: "early.m4a" },
      { ...common, id: "clip__hf2", tagName: "video", src: "clip.mp4" },
      { ...common, id: "pic__hf2", tagName: "image", src: "pic.png" },
    ];
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.composition.audios.push({
      id: "early",
      src: "early.m4a",
      start: 1,
      end: 4,
      mediaStart: 0,
      layer: 0,
      type: "audio",
    });
    input.compiled.droppedMediaIds = new Set(["early__hf2", "clip__hf2", "pic__hf2"]);

    await runProbeStage(input);

    expect(input.composition.audios.map((audio) => audio.id)).toEqual(["early"]);
    expect(input.composition.videos).toEqual([]);
    expect(input.composition.images).toEqual([]);
  });

  it("moves an audio's start without moving a video track that shares its id", async () => {
    resetRetryMocks();
    browserMediaResults = [
      {
        id: "v-audio",
        tagName: "audio",
        src: "a.m4a",
        start: 0,
        end: 6,
        duration: 6,
        mediaStart: 4,
        loop: false,
        hasAudio: false,
        volume: 1,
        muted: false,
      },
    ];
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.composition.audios.push(
      { id: "v-audio", src: "a.m4a", start: 0, end: 6, mediaStart: 2, layer: 0, type: "audio" },
      { id: "v-audio", src: "v.mp4", start: 0, end: 6, mediaStart: 0, layer: 0, type: "video" },
    );
    input.compiled.html =
      `<video id="v" src="v.mp4" data-start="0" data-duration="6" data-has-audio="true"></video>` +
      `<audio id="v-audio" src="a.m4a" data-start="0" data-duration="6" data-playback-start="2"></audio>`;

    await runProbeStage(input);

    expect(input.composition.audios.map((audio) => audio.mediaStart)).toEqual([4, 0]);
  });

  it("reconciles a nested source's selected runtime URL before media-type preflight", async () => {
    resetRetryMocks();
    browserMediaResults = [
      {
        id: "clip",
        tagName: "video",
        src: "runtime-still.asset",
        start: 0,
        end: 5,
        duration: 5,
        mediaStart: 0,
        loop: false,
        hasAudio: false,
        volume: 1,
        muted: false,
      },
    ];
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.composition.duration = 5;
    input.composition.videos.push({
      id: "clip",
      src: "fallback.mp4",
      start: 0,
      end: 5,
      mediaStart: 0,
      loop: false,
      hasAudio: false,
    });
    input.compiled.html = `<video id="clip" data-start="0" data-end="5">
      <source src="fallback.mp4" data-var-src="clip_src">
    </video>`;
    input.job.config.variables = { clip_src: "runtime-still.asset" };

    await runProbeStage(input);

    expect(input.composition.videos[0]?.src).toBe("runtime-still.asset");
    expect(mediaPreflightComposition).toBe(input.composition);
  });

  it.each(["take one.mp4", "café.mp4", "take%20one.mp4", "caf%C3%A9.mp4"])(
    "mixes the sound of a clip whose src is written %s once, however the browser spells it",
    async (name) => {
      resetRetryMocks();
      const timing = { start: 0, end: 5, duration: 5, mediaStart: 0, loop: false, volume: 1 };
      browserMediaResults = [
        {
          id: "clip",
          tagName: "video",
          src: new URL(name, "http://127.0.0.1:0/").href,
          hasAudio: true,
          muted: false,
          ...timing,
        },
      ];
      const { runProbeStage } = await import("./probeStage.js");
      const { appendAutoDetectedVideoAudio } = await import("./extractVideosStage.js");
      const input = makeProbeInput({});
      input.composition.duration = 5;
      input.composition.videos.push({
        id: "clip",
        src: name,
        start: 0,
        end: 5,
        mediaStart: 0,
        loop: false,
        hasAudio: true,
      });
      input.composition.audios.push({
        id: videoAudioId("clip"),
        src: name,
        start: 0,
        end: 5,
        mediaStart: 0,
        layer: 0,
        type: "video",
      });

      await runProbeStage({ ...input, measuresShownBoxes: true });
      appendAutoDetectedVideoAudio(input.composition, [
        { videoId: "clip", metadata: { hasAudio: true } },
      ]);

      expect(input.composition.videos[0]?.src).toBe(name);
      expect(input.composition.audios.map((audio) => audio.id)).toEqual([videoAudioId("clip")]);
    },
  );

  it("mixes a video once at its authored gain when a source child selects another file", async () => {
    resetRetryMocks();
    const timing = { start: 0, mediaStart: 0, loop: false };
    browserMediaResults = [
      {
        ...timing,
        id: "clip",
        tagName: "video",
        src: "selected.mp4",
        end: 5,
        duration: 5,
        durationInferred: true,
        hasAudio: true,
        muted: false,
        volume: 0.4,
      },
    ];
    const { runProbeStage } = await import("./probeStage.js");
    const { appendAutoDetectedVideoAudio } = await import("./extractVideosStage.js");
    const input = makeProbeInput({});
    input.composition.duration = 5;
    const placeholder = { ...timing, src: "placeholder.mp4", end: 3 };
    input.composition.videos.push({ ...placeholder, id: "clip", hasAudio: true });
    input.composition.audios.push({
      ...placeholder,
      id: videoAudioId("clip"),
      layer: 0,
      type: "video",
      volume: 0.4,
    });
    input.compiled.html = `<video id="clip" data-hf-inferred-duration data-volume="0.4">
      <source src="placeholder.mp4" data-var-src="take">
    </video>`;
    input.job.config.variables = { take: "selected.mp4" };

    await runProbeStage(input);
    appendAutoDetectedVideoAudio(input.composition, [
      { videoId: "clip", metadata: { hasAudio: true } },
    ]);

    expect(input.composition.audios).toMatchObject([{ src: "selected.mp4", end: 5, volume: 0.4 }]);
  });

  it("uses selected intrinsic duration only when the variable-bound duration was inferred", async () => {
    resetRetryMocks();
    const media = (
      id: string,
      duration: number,
      durationInferred: boolean,
    ): Record<string, unknown> => ({
      id,
      tagName: "audio",
      src: `${id}-selected.wav`,
      start: 0,
      end: duration,
      duration,
      durationInferred,
      mediaStart: 0,
      loop: false,
      hasAudio: true,
      volume: 1,
      muted: false,
    });
    browserMediaResults = [
      media("longer-inferred", 6.530612, true),
      media("longer-authored", 6.530612, false),
      media("shorter-inferred", 3.836939, true),
    ];
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.composition.duration = 7;
    input.composition.audios.push(
      {
        id: "longer-inferred",
        src: "short.wav",
        start: 0,
        end: 3.836939,
        mediaStart: 0,
        layer: 0,
        volume: 1,
        type: "audio",
      },
      {
        id: "longer-authored",
        src: "short.wav",
        start: 0,
        end: 3.836939,
        mediaStart: 0,
        layer: 0,
        volume: 1,
        type: "audio",
      },
      {
        id: "shorter-inferred",
        src: "long.wav",
        start: 0,
        end: 6.530612,
        mediaStart: 0,
        layer: 0,
        volume: 1,
        type: "audio",
      },
    );
    input.compiled.html = `
      <audio id="longer-inferred" src="short.wav" data-var-src="a" data-hf-inferred-duration></audio>
      <audio id="longer-authored" src="short.wav" data-var-src="b" data-duration="3.836939"></audio>
      <audio id="shorter-inferred" src="long.wav" data-var-src="c" data-hf-inferred-duration></audio>`;
    input.job.config.variables = { a: "a.wav", b: "b.wav", c: "c.wav" };

    await runProbeStage(input);

    expect(input.composition.audios.map((audio) => audio.end)).toEqual([
      6.530612, 3.836939, 3.836939,
    ]);
  });

  it("passes cancellation through and closes probe-owned resources when preflight rejects", async () => {
    resetRetryMocks();
    mediaPreflightError = new Error("ASSET_MEDIA_TYPE_MISMATCH");
    const controller = new AbortController();
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.abortSignal = controller.signal;

    await expect(runProbeStage(input)).rejects.toThrow("ASSET_MEDIA_TYPE_MISMATCH");

    expect(mediaPreflightSignal).toBe(controller.signal);
    expect(closeCaptureSessionCallCount).toBe(1);
    expect(fileServerCloseCallCount).toBe(1);
    mediaPreflightError = null;
  });

  it("closes probe-owned resources when cancellation lands after an empty preflight", async () => {
    resetRetryMocks();
    const controller = new AbortController();
    afterMediaPreflight = () => controller.abort(new Error("render cancelled"));
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.abortSignal = controller.signal;
    input.assertNotAborted = () => controller.signal.throwIfAborted();

    await expect(runProbeStage(input)).rejects.toThrow("render cancelled");

    expect(closeCaptureSessionCallCount).toBe(1);
    expect(fileServerCloseCallCount).toBe(1);
  });

  it.each([1, 2])(
    "closes probe-owned resources when cancellation lands at the browser's check %i",
    async (check) => {
      resetRetryMocks();
      const { runProbeStage } = await import("./probeStage.js");
      const input = makeProbeInput({});
      let checks = 0;
      input.assertNotAborted = () => {
        if (++checks === check) throw new Error("render cancelled");
      };

      await expect(runProbeStage(input)).rejects.toThrow("render cancelled");

      expect(fileServerCloseCallCount).toBe(1);
      expect(closeCaptureSessionCallCount).toBe(check === 1 ? 0 : 1);
    },
  );

  it("launches a probe when a static-duration composition inserts video at runtime", async () => {
    capturedCfgs.length = 0;
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.composition.duration = 5;
    input.compiled.html = `<script>
      const video = document.createElement("video");
      video.id = "gameplay";
      video.src = "gameplay.mp4";
      video.dataset.start = "0";
      video.dataset.duration = "5";
      document.body.appendChild(video);
    </script>`;

    await runProbeStage(input);

    expect(capturedCfgs.length).toBeGreaterThan(0);
  });

  it("launches a probe when a static-duration composition inserts audio at runtime", async () => {
    capturedCfgs.length = 0;
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.composition.duration = 5;
    input.compiled.html = `<script>
      const audio = document.createElement("audio");
      audio.src = "music.mp3";
      document.body.appendChild(audio);
    </script>`;

    await runProbeStage(input);

    expect(capturedCfgs.length).toBeGreaterThan(0);
  });

  it("probes and reconciles synchronous src mutations on existing video and audio", async () => {
    resetRetryMocks();
    capturedCfgs.length = 0;
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    const videoA = `assets/video-a-${hash("sanitized-video-a")}.mp4`;
    const videoB = `assets/video-b-${hash("sanitized-video-b")}.mp4`;
    const audioA = `assets/audio-a-${hash("sanitized-audio-a")}.wav`;
    const audioB = `assets/audio-b-${hash("sanitized-audio-b")}.wav`;
    expect(hash("sanitized-video-a")).not.toBe(hash("sanitized-video-b"));
    expect(hash("sanitized-audio-a")).not.toBe(hash("sanitized-audio-b"));
    browserMediaResults = [
      {
        id: "clip",
        tagName: "video",
        src: videoB,
        start: 0,
        end: 5,
        duration: 5,
        mediaStart: 0,
        loop: false,
        hasAudio: false,
        volume: 1,
        muted: true,
      },
      {
        id: "voice",
        tagName: "audio",
        src: audioB,
        start: 0,
        end: 5,
        duration: 5,
        mediaStart: 0,
        loop: false,
        hasAudio: true,
        volume: 1,
        muted: false,
      },
    ];
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.composition.duration = 5;
    input.composition.videos.push({
      id: "clip",
      src: videoA,
      start: 0,
      end: 5,
      mediaStart: 0,
      loop: false,
      hasAudio: false,
    });
    input.composition.audios.push({
      id: "voice",
      src: audioA,
      start: 0,
      end: 5,
      mediaStart: 0,
      layer: 0,
      volume: 1,
      type: "audio",
    });
    input.compiled.html = `<video id="clip" src="${videoA}"></video>
      <audio id="voice" src="${audioA}"></audio>
      <script>
        const clip = document.getElementById("clip");
        clip.src = ${JSON.stringify(videoB)};
        document.querySelector("#voice").setAttribute("src", ${JSON.stringify(audioB)});
      </script>`;

    await runProbeStage(input);

    expect(capturedCfgs.length).toBeGreaterThan(0);
    expect(input.composition.videos[0]?.src).toBe(videoB);
    expect(input.composition.audios[0]?.src).toBe(audioB);
    expect(mediaPreflightComposition).toBe(input.composition);
  });

  it("probes a video source write after an inner binding shadows its variable", async () => {
    resetRetryMocks();
    capturedCfgs.length = 0;
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.composition.duration = 5;
    input.composition.videos.push({
      id: "clip",
      src: "a.mp4",
      start: 0,
      end: 5,
      mediaStart: 0,
      loop: false,
      hasAudio: false,
    });
    input.compiled.html = `<video id="clip" src="a.mp4"></video><img id="poster" src="a.png">
      <script>const target = document.getElementById("clip");
      { const target = document.getElementById("poster"); target.src = "b.png"; }
      target.src = "b.mp4";</script>`;
    browserMediaResults = [
      {
        id: "clip",
        tagName: "video",
        src: "b.mp4",
        start: 0,
        end: 5,
        duration: 5,
        mediaStart: 0,
        loop: false,
        hasAudio: false,
        volume: 1,
        muted: true,
      },
    ];
    await runProbeStage(input);
    expect(capturedCfgs.length).toBeGreaterThan(0);
    expect(input.composition.videos[0]?.src).toBe("b.mp4");
  });

  it("does not probe for img or script src mutations", async () => {
    resetRetryMocks();
    capturedCfgs.length = 0;
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.composition.duration = 5;
    input.compiled.html = `<img id="poster" src="a.png"><script id="loader"></script>
      <script>
        document.getElementById("poster").src = "b.png";
        document.getElementById("loader").setAttribute("src", "loader-b.js");
      </script>`;

    await runProbeStage(input);

    expect(capturedCfgs).toHaveLength(0);
  });

  it("opens a page for a video larger than the canvas, and none for a film without one", async () => {
    resetRetryMocks();
    const { runProbeStage } = await import("./probeStage.js");
    for (const measuresShownBoxes of [false, true]) {
      capturedCfgs.length = 0;
      const input = makeProbeInput({});
      input.composition.duration = 5;
      input.compiled.html = `<video id="clip" src="clip.mp4" data-start="0" data-duration="5"></video>`;
      await runProbeStage({ ...input, measuresShownBoxes });
      expect(capturedCfgs.length > 0, `measuresShownBoxes ${measuresShownBoxes}`).toBe(
        measuresShownBoxes,
      );
    }
  });

  it("probes when a source child of existing media is mutated", async () => {
    resetRetryMocks();
    capturedCfgs.length = 0;
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.composition.duration = 5;
    input.compiled.html = `<video id="clip"><source id="clip-source" src="video-a.mp4"></video>
      <script>document.getElementById("clip-source").src = "video-b.mp4";</script>`;

    await runProbeStage(input);

    expect(capturedCfgs.length).toBeGreaterThan(0);
  });

  it("launches a probe when a static-duration composition uses the Audio constructor", async () => {
    capturedCfgs.length = 0;
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.composition.duration = 5;
    input.compiled.html = `<script>
      const audio = new Audio("music.mp3");
      document.body.appendChild(audio);
    </script>`;

    await runProbeStage(input);

    expect(capturedCfgs.length).toBeGreaterThan(0);
  });

  it("launches a probe when script-inserted markup contains timed video", async () => {
    capturedCfgs.length = 0;
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.composition.duration = 5;
    input.compiled.html = `<script>
      document.body.insertAdjacentHTML(
        "beforeend",
        '<video id="gameplay" src="gameplay.mp4" data-start="0" data-duration="5"></video>',
      );
    </script>`;

    await runProbeStage(input);

    expect(capturedCfgs.length).toBeGreaterThan(0);
  });

  it("launches a probe when script-inserted markup contains timed audio", async () => {
    capturedCfgs.length = 0;
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.composition.duration = 5;
    input.compiled.html = `<script>
      document.body.insertAdjacentHTML(
        "beforeend",
        '<audio id="music" src="music.mp3" data-start="0" data-duration="5"></audio>',
      );
    </script>`;

    await runProbeStage(input);

    expect(capturedCfgs.length).toBeGreaterThan(0);
  });

  it("launches a probe for a static-duration composition with variable-bound audio", async () => {
    capturedCfgs.length = 0;
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.composition.duration = 5;
    input.compiled.html = `<audio id="voice" src="fallback.wav" data-var-src="voice_src"></audio>`;
    input.job.config.variables = { voice_src: "row-02.wav" };

    await runProbeStage(input);

    expect(capturedCfgs.length).toBeGreaterThan(0);
  });

  it("passes forceScreenshot:true to createCaptureSession when stage input carries it but cfg does not (low-memory mode fix #1236)", async () => {
    capturedCfgs.length = 0;

    const { runProbeStage } = await import("./probeStage.js");

    // Simulate renderOrchestrator / plan.ts after the low-memory bump:
    //   cfg.forceScreenshot = false  (compileStage resolved it without the bump)
    //   stage forceScreenshot = true (orchestrator detected lowMemoryMode and bumped)
    const input = makeProbeInput({ cfgForceScreenshot: false, stageForceScreenshot: true });

    await runProbeStage(input);

    expect(capturedCfgs.length).toBeGreaterThan(0);
    const capturedCfg = capturedCfgs[0] as { forceScreenshot: boolean };
    expect(capturedCfg.forceScreenshot).toBe(true);
    // Caller-owned cfg must not be mutated
    expect(input.cfg.forceScreenshot).toBe(false);
  });

  it("defers the probe's still-frame check and gives its session the render's memo and page hash", async () => {
    capturedOptions.length = 0;
    const { runProbeStage } = await import("./probeStage.js");
    const staticDedupMemo = {};
    await runProbeStage({ ...makeProbeInput({}), staticDedupMemo });
    const options = capturedOptions[0] as {
      deferStaticDedup?: boolean;
      staticDedupMemo?: object;
      compositionHash?: string;
    };
    expect(options.deferStaticDedup).toBe(true);
    expect(options.staticDedupMemo).toBe(staticDedupMemo);
    expect(options.compositionHash).toMatch(/^[0-9a-f]{16}$/);
  });

  it("reports the deferred check's screenshots to the render's stall watcher when its session is reused", async () => {
    capturedOptions.length = 0;
    notedStaticDedupActivity.length = 0;
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    await runProbeStage(input);
    const options = capturedOptions[0] as { onStaticDedupActivity?: () => void };
    options.onStaticDedupActivity?.();
    expect(notedStaticDedupActivity).toEqual([input.job]);
  });

  it("passes forceScreenshot:false through unchanged when neither cfg nor stage input forces it", async () => {
    capturedCfgs.length = 0;

    const { runProbeStage } = await import("./probeStage.js");

    const input = makeProbeInput({ cfgForceScreenshot: false, stageForceScreenshot: false });

    await runProbeStage(input);

    expect(capturedCfgs.length).toBeGreaterThan(0);
    const capturedCfg = capturedCfgs[0] as { forceScreenshot: boolean };
    expect(capturedCfg.forceScreenshot).toBe(false);
  });
});

describe("runProbeStage — render variable threading", () => {
  it("passes render variables to the duration-discovery capture session", async () => {
    resetRetryMocks();
    capturedOptions.length = 0;
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({ stageForceScreenshot: false });
    input.job.config.variables = { short: true, sceneCount: 2 };

    await runProbeStage(input);

    expect(capturedOptions[0]).toMatchObject({
      variables: { short: true, sceneCount: 2 },
    });
  });
});

describe("probeVideoHold", () => {
  it("holds each readable local video with its size, leaving runtime-set and remote sources live", async () => {
    resetRetryMocks();
    mediaSizes.set("/p/4k.mp4", { width: 3840, height: 2160 });
    const html = `<body>
      <video id="local" src="4k.mp4"></video>
      <video id="bound" src="4k.mp4" data-var-src="clip"></video>
      <video id="sourced"><source src="4k.mp4" data-var-src="clip"></video>
      <video id="remote" src="https://cdn.example/4k.mp4"></video>
      <video id="unreadable" src="missing.mp4"></video>
    </body>`;
    const videos = ["local", "bound", "sourced", "remote", "unreadable"].map((id) => ({
      id,
      src:
        id === "remote"
          ? "https://cdn.example/4k.mp4"
          : id === "unreadable"
            ? "missing.mp4"
            : "4k.mp4",
    }));

    expect(await probeVideoHold(videos, html, "/p", "/p/compiled")).toEqual({
      skipReadinessVideoIds: ["local"],
      videoMetadataHints: [{ id: "local", width: 3840, height: 2160 }],
    });
  });
});

describe("probeHoldFitsCapture", () => {
  it("lets capture reuse the probe page only when capture holds every video the probe held", () => {
    expect(probeHoldFitsCapture(["a", "b"], ["a", "b", "c"])).toBe(true);
    expect(probeHoldFitsCapture(["a", "b"], ["a"])).toBe(false);
    expect(probeHoldFitsCapture(undefined, [])).toBe(true);
  });
});

describe("runProbeStage — video hold", () => {
  // fails without the fix: the probe page loaded every clip live, so 40 clips of one 4K file froze Chrome.
  it("opens the probe page with the composition's local videos held at their FFmpeg size", async () => {
    resetRetryMocks();
    capturedOptions.length = 0;
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({ stageForceScreenshot: false });
    mediaSizes.set(`${input.projectDir}/4k.mp4`, { width: 3840, height: 2160 });
    input.composition.videos = [
      { id: "c0", src: "4k.mp4", start: 0, end: 2, mediaStart: 0, hasAudio: false },
      { id: "c1", src: "4k.mp4", start: 2, end: 4, mediaStart: 30, hasAudio: false },
    ] as never[];

    await runProbeStage(input);

    expect(capturedOptions[0]).toMatchObject({
      skipReadinessVideoIds: ["c0", "c1"],
      videoMetadataHints: [
        { id: "c0", width: 3840, height: 2160 },
        { id: "c1", width: 3840, height: 2160 },
      ],
    });
  });
});

describe("runProbeStage — page motion blur", () => {
  // The probe session is reused for capture, so it must carry the render's "off" like any session.
  it("passes pageMotionBlur to the probe session so a reused session installs the off global", async () => {
    capturedOptions.length = 0;
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({ stageForceScreenshot: false });
    input.job.config.pageMotionBlur = "off";

    await runProbeStage(input);

    expect(capturedOptions[0]).toMatchObject({ pageMotionBlur: "off" });
  });

  it("leaves pageMotionBlur unset when the render does not ask for off", async () => {
    capturedOptions.length = 0;
    const { runProbeStage } = await import("./probeStage.js");

    await runProbeStage(makeProbeInput({ stageForceScreenshot: false }));

    expect(capturedOptions[0]).not.toHaveProperty("pageMotionBlur", "off");
  });
});

describe("runProbeStage — capture jpeg quality", () => {
  // A sequential disk render reuses this session for every frame, so its quality is the render's.
  for (const [preset, expected] of [
    ["draft", 80],
    ["standard", 100],
    ["high", 100],
  ] as const) {
    it(`captures ${preset} renders at jpeg quality ${expected}`, async () => {
      capturedOptions.length = 0;
      const { runProbeStage } = await import("./probeStage.js");
      const input = makeProbeInput({ stageForceScreenshot: false });
      input.job.config.quality = preset;

      await runProbeStage(input);

      expect(capturedOptions[0]).toMatchObject({ format: "jpeg", quality: expected });
    });
  }
});

describe("runProbeStage — decimal duration frame count", () => {
  it("reproduces all 14 cumulative final-frame indices from the field report", async () => {
    const { runProbeStage } = await import("./probeStage.js");
    const segmentFrameCounts = [
      484, 728, 551, 633, 477, 257, 383, 305, 446, 640, 414, 511, 904, 3028,
    ];
    const expectedTailFrames = [
      483, 1211, 1762, 2395, 2872, 3129, 3512, 3817, 4263, 4903, 5317, 5828, 6732, 9760,
    ];
    let cumulativeFrames = 0;
    const actualTailFrames: number[] = [];

    for (const frameCount of segmentFrameCounts) {
      const input = makeProbeInput({});
      input.job.config.fps = { num: 30, den: 1 };
      const duration = (frameCount - 0.01) / 30;
      input.composition.duration = duration;
      input.compiled.staticDuration = duration;

      const result = await runProbeStage(input);

      expect(result.totalFrames).toBe(frameCount);
      cumulativeFrames += result.totalFrames;
      actualTailFrames.push(cumulativeFrames - 1);
    }

    expect(actualTailFrames).toEqual(expectedTailFrames);
    expect(cumulativeFrames).toBe(9761);
  });

  it("covers the final 60fps sample when duration extends fractionally past it", async () => {
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.job.config.fps = { num: 60, den: 1 };
    input.composition.duration = 79.402;
    input.compiled.staticDuration = 79.402;

    const result = await runProbeStage(input);

    expect(result.totalFrames).toBe(4765);
    expect((result.totalFrames - 1) / 60).toBeLessThan(result.duration);
  });

  it("does not add a frame for a six-decimal duration rounded from an exact frame boundary", async () => {
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.composition.duration = 32.866667;
    input.compiled.staticDuration = 32.866667;

    const result = await runProbeStage(input);

    expect(result.totalFrames).toBe(986);
  });

  it("still ceilings a duration that genuinely extends into the next frame", async () => {
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    input.composition.duration = 32.867;
    input.compiled.staticDuration = 32.867;

    const result = await runProbeStage(input);

    expect(result.totalFrames).toBe(987);
  });
});

describe("runProbeStage — transient browser error retry (#1687)", () => {
  async function runWithTransientInitializeError(message: string) {
    resetRetryMocks();
    capturedCfgs.length = 0;
    initializeSessionError = new Error(message);
    initializeSessionFailUntilAttempt = 1;

    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({ cfgForceScreenshot: false, stageForceScreenshot: false });
    const result = await runProbeStage(input);

    expect(initializeSessionCallCount).toBe(2);
    expect(closeCaptureSessionCallCount).toBe(1);
    expect(result.duration).toBe(5);
    expect(result.probeSession).not.toBeNull();
  }

  async function expectInitializeFailure(input: {
    message: string;
    expectedMessage: string;
    expectedAttempts: number;
  }) {
    resetRetryMocks();
    capturedCfgs.length = 0;
    initializeSessionError = new Error(input.message);
    initializeSessionFailUntilAttempt = 999;

    const { runProbeStage } = await import("./probeStage.js");
    const probeInput = makeProbeInput({ cfgForceScreenshot: false, stageForceScreenshot: false });

    await expect(runProbeStage(probeInput)).rejects.toThrow(input.expectedMessage);
    expect(initializeSessionCallCount).toBe(input.expectedAttempts);
    expect(closeCaptureSessionCallCount).toBe(input.expectedAttempts);
  }

  it("gives a second attempt and a reopened probe the render's record of a passed setup", async () => {
    const onSetupPassed = () => {};
    const { runProbeStage } = await import("./probeStage.js");
    const opened = async (arrange: () => void) => {
      resetRetryMocks();
      capturedOptions.length = 0;
      arrange();
      await runProbeStage({ ...makeProbeInput({}), onSetupPassed });
      return capturedOptions.map(
        (options) => (options as { onSetupPassed?: unknown }).onSetupPassed,
      );
    };
    expect(
      await opened(() => {
        initializeSessionError = new Error("Target closed");
        initializeSessionFailUntilAttempt = 1;
      }),
    ).toEqual([onSetupPassed, onSetupPassed]);
    expect(
      await opened(() => {
        probeBeginFrameAlive = false;
      }),
    ).toEqual([onSetupPassed, onSetupPassed]);
  });

  it("uses the replacement session after a BeginFrame liveness fallback", async () => {
    resetRetryMocks();
    capturedCfgs.length = 0;
    probeBeginFrameAlive = false;

    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({ cfgForceScreenshot: false, stageForceScreenshot: false });

    const result = await runProbeStage(input);

    expect(createSessionCallCount).toBe(2);
    expect(closedSessions).toEqual([createdSessions[0]]);
    expect(capturedCfgs[1]).toMatchObject({ forceScreenshot: true });
    expect(beginFrameProbeCalls).toEqual([
      {
        page: createdSessions[0]?.page,
        timeoutMs: 30_000,
        frameTimeTicks: 95,
        intervalMs: 1,
      },
    ]);
    expect(durationProbeSessions).toEqual([createdSessions[1]]);
    expect(result.probeSession).toBe(createdSessions[1]);
    expect(result.beginFrameStalled).toBe(true);
  });

  it("retries once on a transient 'Navigating frame was detached' error and succeeds", async () => {
    await runWithTransientInitializeError("Navigating frame was detached");
  });

  it("retries once on a browser-probe navigation timeout and succeeds", async () => {
    await runWithTransientInitializeError("Navigation timeout of 60000 ms exceeded");
  });

  it("throws immediately on a non-transient error without retrying", async () => {
    await expectInitializeFailure({
      message: "FONT_FETCH_FAILED: Inter",
      expectedMessage: "FONT_FETCH_FAILED",
      expectedAttempts: 1,
    });
  });

  it("throws after exhausting retry attempts on persistent transient errors", async () => {
    await expectInitializeFailure({
      message: "Target closed",
      expectedMessage: "Target closed",
      expectedAttempts: 2,
    });
  });

  it("retries once on a pollHfReady zero-duration timeout (renderReady: false) and succeeds", async () => {
    await runWithTransientInitializeError(
      "[FrameCapture] Composition has zero duration.\n  Runtime ready: false, __player: true, __hf.seek: true, GSAP timeline: true, data-duration: 53.3s",
    );
  });

  it("throws immediately on a permanent zero-duration error (renderReady: true — genuine authoring bug)", async () => {
    await expectInitializeFailure({
      message:
        "[FrameCapture] Composition has zero duration.\n  Runtime ready: true, __player: true, __hf.seek: true, GSAP timeline: false, data-duration: not set",
      expectedMessage: "Runtime ready: true",
      expectedAttempts: 1,
    });
  });

  it("retries on a transient browser LAUNCH failure (createCaptureSession throws)", async () => {
    resetRetryMocks();
    capturedCfgs.length = 0;
    createSessionError = new Error("Failed to launch the browser process!");
    createSessionFailUntilAttempt = 1;

    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({ cfgForceScreenshot: false, stageForceScreenshot: false });

    const result = await runProbeStage(input);

    expect(createSessionCallCount).toBe(2);
    expect(closeCaptureSessionCallCount).toBe(0);
    expect(result.duration).toBe(5);
    expect(result.probeSession).not.toBeNull();
  });
});

describe("reportedLengthSource", () => {
  it("names a media clip by tag, trim and a hash of its file name, never its path", () => {
    const reported = reportedLengthSource({
      from: "media",
      tag: "video",
      src: "https://cdn.example/private/customer/Full Source.mp4?token=secret#t=2",
      trimmed: false,
    });
    expect(reported).toEqual({
      from: "media",
      tag: "video",
      trimmed: false,
      srcHash: createHash("sha256").update("Full Source.mp4").digest("hex").slice(0, 12),
    });
    expect(JSON.stringify(reported)).not.toMatch(/customer|secret|Full Source/);
    expect(reportedLengthSource({ from: "timeline" })).toEqual({ from: "timeline" });
    expect(reportedLengthSource(null)).toBeNull();
  });
});

describe("runProbeStage — a page call that never answers", () => {
  it("says which probe step stopped, keeping the browser's own words", async () => {
    resetRetryMocks();
    browserMediaError = new Error(
      "Runtime.callFunctionOn timed out. Increase the 'protocolTimeout' setting in launch/connect calls for a higher timeout if needed.",
    );
    const { runProbeStage } = await import("./probeStage.js");
    try {
      await expect(runProbeStage(makeProbeInput({}))).rejects.toThrow(
        "Preparing the render stopped while listing the film's videos, audio and images: Runtime.callFunctionOn timed out.",
      );
    } finally {
      browserMediaError = null;
    }
  });

  it("leaves the words of a font or picture that never loaded as they are", async () => {
    resetRetryMocks();
    const { PageNotReadyError } = await import("@hyperframes/engine");
    browserMediaError = new PageNotReadyError("font", "Never Font");
    const { runProbeStage } = await import("./probeStage.js");
    try {
      await expect(runProbeStage(makeProbeInput({}))).rejects.toThrow(
        /^The font Never Font didn't load, so the export stopped\.$/,
      );
    } finally {
      browserMediaError = null;
    }
  });

  it("leaves a bare out-of-memory message as it is, so it is still read as memory exhaustion", async () => {
    resetRetryMocks();
    browserMediaError = new Error("Out of memory");
    const { runProbeStage } = await import("./probeStage.js");
    try {
      await expect(runProbeStage(makeProbeInput({}))).rejects.toThrow(/^Out of memory$/);
    } finally {
      browserMediaError = null;
    }
  });
});

describe("runProbeStage — runtime blob and inline data audio", () => {
  const SAMPLE_WAV_BYTES = Buffer.from("RIFF$\x00\x00\x00WAVEfmt ", "binary");

  // fails without the fix: a helper function that assigns URL.createObjectURL(...) to an audio element
  // escaped static selector resolution, so static-duration compositions skipped the browser probe.
  it("probes when a script calls createObjectURL on a page with media elements", () => {
    const withAudio = `<html><body><audio id="ambience" data-start="0" data-duration="5"></audio><script>
      function attach(el, blob) { el.src = URL.createObjectURL(blob); }
      attach(document.getElementById("ambience"), new Blob([]));
    </script></body></html>`;
    const withoutMedia = `<html><body><canvas id="c"></canvas><script>URL.createObjectURL(new Blob([]));</script></body></html>`;
    expect(hasRuntimeMediaChanges(withAudio)).toBe(true);
    expect(hasRuntimeMediaChanges(withoutMedia)).toBe(false);
  });

  // fails without the fix: browser-discovered blob: audio stayed as a blob: URL in composition.audios,
  // which audioMixer cannot open on disk ("Source not found for audio element ... src=\"blob:...\"").
  it("materializes same-origin blob audio from the probe page into compiledDir and deduplicates shared blobs", async () => {
    resetRetryMocks();
    const { existsSync, readFileSync } = await import("node:fs");
    const stageDir = mkdtempSync(join(tmpdir(), "hf-probe-blob-"));
    const blobUrl = "blob:http://127.0.0.1:0/11111111-2222-3333-4444-555555555555";
    let fetchCalls = 0;
    pageEvaluateHandler = async (_fn, url) => {
      fetchCalls += 1;
      expect(url).toBe(blobUrl);
      return { ok: true, base64: SAMPLE_WAV_BYTES.toString("base64"), mimeType: "audio/wav" };
    };
    browserMediaResults = [
      {
        id: "audio-morning-ambience",
        tagName: "audio",
        src: blobUrl,
        start: 0,
        end: 5,
        duration: 5,
        durationInferred: false,
        mediaStart: 0,
        playbackRate: 1,
        loop: false,
        hasAudio: true,
        volume: 1,
        muted: false,
      },
      {
        id: "audio-morning-ambience-copy",
        tagName: "audio",
        src: blobUrl,
        start: 2,
        end: 5,
        duration: 3,
        durationInferred: false,
        mediaStart: 0,
        playbackRate: 1,
        loop: false,
        hasAudio: true,
        volume: 1,
        muted: false,
      },
    ];
    try {
      const { runProbeStage } = await import("./probeStage.js");
      const input = makeProbeInput({});
      input.projectDir = stageDir;
      input.workDir = stageDir;
      await runProbeStage(input);

      expect(fetchCalls).toBe(1);
      expect(input.composition.audios).toHaveLength(2);
      const [first, second] = input.composition.audios as Array<{ src: string }>;
      expect(first!.src).toMatch(/^__hf_runtime_audio\/[0-9a-f]{16}\.wav$/);
      expect(second!.src).toBe(first!.src);
      const onDisk = join(stageDir, "compiled", first!.src);
      expect(existsSync(onDisk)).toBe(true);
      expect(readFileSync(onDisk).equals(SAMPLE_WAV_BYTES)).toBe(true);
    } finally {
      rmSync(stageDir, { recursive: true, force: true });
    }
  });

  it("keeps wrapped base64 audio when the browser reports escaped newlines", async () => {
    resetRetryMocks();
    const { readFileSync } = await import("node:fs");
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    const src = "data:audio/wav;base64,Uk\nlG\nRg==";
    const browserSrc = "data:audio/wav;base64,Uk%0AlG%0ARg==";
    input.compiled.html = `<audio id="wrapped" data-start="0" data-duration="1" src="${src}"></audio>`;
    const audios = parseAudioElements(input.compiled.html);
    expect(audios[0]?.src).toBe(src);
    browserMediaResults = [
      { ...audios[0], tagName: "audio", src: browserSrc, duration: 1, muted: false },
    ];

    const composition = { ...input.composition, audios };
    await runProbeStage({ ...input, composition });

    const file = join(input.workDir, "compiled", composition.audios[0]!.src);
    expect(readFileSync(file, "ascii")).toBe("RIFF");
  });

  it("uses the browser's audio bytes when a script replaces a fragment with an escaped hash", async () => {
    resetRetryMocks();
    const { readFileSync } = await import("node:fs");
    const { runProbeStage } = await import("./probeStage.js");
    const input = makeProbeInput({});
    const src = "data:audio/wav,RIFF%23samples";
    input.compiled.html = `<audio id="pulse" data-start="0" data-duration="1" src="data:audio/wav,RIFF#samples"></audio>
      <script>document.getElementById("pulse").src = "${src}"</script>`;
    const audios = parseAudioElements(input.compiled.html);
    expect(audios[0]?.src).toBe("data:audio/wav,RIFF#samples");
    browserMediaResults = [{ ...audios[0], tagName: "audio", src, duration: 1, muted: false }];

    const composition = { ...input.composition, duration: 5, audios };
    await runProbeStage({ ...input, composition });

    const file = join(input.workDir, "compiled", composition.audios[0]!.src);
    expect(readFileSync(file, "ascii")).toBe("RIFF#samples");
  });

  // fails without the fix: static data:audio/... URIs stayed raw in composition.audios and failed audioMixer.
  it("materializes inline data: audio even when no browser probe runs", async () => {
    resetRetryMocks();
    const { existsSync, readFileSync } = await import("node:fs");
    const stageDir = mkdtempSync(join(tmpdir(), "hf-probe-data-audio-"));
    try {
      const { runProbeStage } = await import("./probeStage.js");
      const input = makeProbeInput({});
      input.projectDir = stageDir;
      input.workDir = stageDir;
      input.composition.duration = 5;
      input.compiled.html = "<div>static</div>";
      input.composition.audios = [
        {
          id: "sfx-click",
          src: `data:audio/wav;base64,${SAMPLE_WAV_BYTES.toString("base64")}`,
          start: 0,
          end: 1,
          mediaStart: 0,
          loop: false,
          layer: 0,
          volume: 1,
          type: "audio",
        },
      ] as never[];

      await runProbeStage(input);

      const [clip] = input.composition.audios as Array<{ src: string }>;
      expect(clip!.src).toMatch(/^__hf_runtime_audio\/[0-9a-f]{16}\.wav$/);
      const onDisk = join(stageDir, "compiled", clip!.src);
      expect(existsSync(onDisk)).toBe(true);
      expect(readFileSync(onDisk).equals(SAMPLE_WAV_BYTES)).toBe(true);
    } finally {
      rmSync(stageDir, { recursive: true, force: true });
    }
  });
});
