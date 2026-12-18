import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  symlinkSync,
  linkSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { previewToken } from "@hyperframes/core/preview-proof";
import { isKeyedSetting, resolveConfig } from "@hyperframes/engine";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  adoptSegments,
  computeSegmentPlanHash,
  hashReferencedAssets,
  hashSegmentFile,
  probeSegmentFrameCount,
  readSegmentManifest,
  segmentCaptureConfig,
  segmentDirFor,
  segmentManifestKey,
  validateCompletedSegments,
  writeSegmentManifest,
  type SegmentManifest,
  type SegmentManifestEntry,
  type SegmentPlanHashInput,
} from "./segmentManifest.js";
import { segmentOutputPath } from "./segmentPlan.js";

const hashInput: SegmentPlanHashInput = {
  compositionHash: "abc",
  referencedAssetHash: "assets-a",
  cliVersion: "0.8.50",
  totalFrames: 9000,
  segmentFrames: 3000,
  fps: { num: 30, den: 1 },
  width: 1920,
  height: 1080,
  codec: "h264",
  preset: "ultrafast",
  quality: 28,
  bitrate: undefined,
  pixelFormat: "yuv420p",
  imageFormat: "jpeg",
  containerExtension: ".mp4",
  useGpu: false,
  outputWidth: 1920,
  outputHeight: 1080,
  motionBlur: "",
  pageMotionBlur: undefined,
  captureQuality: 80,
  captureConfig: segmentCaptureConfig(resolveConfig(), {}),
  forceDrawElement: false,
  forcedScreenshot: false,
};

describe("computeSegmentPlanHash", () => {
  it("does not reuse authored-blur segments when page blur is explicitly off", () => {
    expect(computeSegmentPlanHash({ ...hashInput, pageMotionBlur: "off" })).not.toBe(
      computeSegmentPlanHash(hashInput),
    );
  });
  it("is stable and 16 hex chars", () => {
    const a = computeSegmentPlanHash(hashInput);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(computeSegmentPlanHash({ ...hashInput })).toBe(a);
  });

  it("changes when any byte-determining input changes", () => {
    // Every field here changes the encoded bytes, so reusing a segment across
    // a change in any of them would splice two different encodes together.
    const a = computeSegmentPlanHash(hashInput);
    expect(computeSegmentPlanHash({ ...hashInput, segmentFrames: 1500 })).not.toBe(a);
    expect(computeSegmentPlanHash({ ...hashInput, quality: 18 })).not.toBe(a);
    expect(computeSegmentPlanHash({ ...hashInput, compositionHash: "abd" })).not.toBe(a);
    expect(computeSegmentPlanHash({ ...hashInput, referencedAssetHash: "assets-b" })).not.toBe(a);
    expect(computeSegmentPlanHash({ ...hashInput, cliVersion: "0.8.51" })).not.toBe(a);
    expect(computeSegmentPlanHash({ ...hashInput, totalFrames: 8999 })).not.toBe(a);
    expect(computeSegmentPlanHash({ ...hashInput, fps: { num: 60, den: 1 } })).not.toBe(a);
    expect(computeSegmentPlanHash({ ...hashInput, width: 1280 })).not.toBe(a);
    expect(computeSegmentPlanHash({ ...hashInput, height: 720 })).not.toBe(a);
    expect(computeSegmentPlanHash({ ...hashInput, codec: "h265" })).not.toBe(a);
    expect(computeSegmentPlanHash({ ...hashInput, preset: "slow" })).not.toBe(a);
    expect(computeSegmentPlanHash({ ...hashInput, bitrate: "8M" })).not.toBe(a);
    expect(computeSegmentPlanHash({ ...hashInput, pixelFormat: "yuv420p10le" })).not.toBe(a);
    expect(computeSegmentPlanHash({ ...hashInput, imageFormat: "png" })).not.toBe(a);
    expect(computeSegmentPlanHash({ ...hashInput, containerExtension: ".webm" })).not.toBe(a);
    expect(computeSegmentPlanHash({ ...hashInput, containerExtension: ".mov" })).not.toBe(a);
    // Review findings on the Phase 2b PR: three byte-affecting inputs that
    // used to be missing. NVENC and libx264 both report codec "h264"; a DPR
    // change captures at a different pixel size than the composition's; a
    // motion-blur sample count changes every averaged frame.
    expect(computeSegmentPlanHash({ ...hashInput, useGpu: true })).not.toBe(a);
    expect(
      computeSegmentPlanHash({ ...hashInput, outputWidth: 3840, outputHeight: 2160 }),
    ).not.toBe(a);
    expect(computeSegmentPlanHash({ ...hashInput, motionBlur: '{"samplesPerFrame":32}' })).not.toBe(
      a,
    );
    expect(computeSegmentPlanHash({ ...hashInput, captureQuality: 100 })).not.toBe(a);
    expect(
      computeSegmentPlanHash({
        ...hashInput,
        captureConfig: segmentCaptureConfig(resolveConfig({ lowMemoryMode: true }), {}),
      }),
    ).not.toBe(a);
    expect(computeSegmentPlanHash({ ...hashInput, forcedScreenshot: true })).not.toBe(a);
    expect(computeSegmentPlanHash({ ...hashInput, forceDrawElement: true })).not.toBe(a);
  });

  it("keys every capture and machine engine setting, and no host one", () => {
    const config = resolveConfig();

    const changed = (value: unknown) =>
      typeof value === "boolean"
        ? !value
        : typeof value === "number"
          ? value + 1
          : `${String(value)}-other`;
    for (const key of Object.keys(config)) {
      const other = { ...config, [key]: changed(config[key as keyof typeof config]) };
      expect({
        key,
        keyed: segmentCaptureConfig(other, {}) !== segmentCaptureConfig(config, {}),
      }).toEqual({
        key,
        keyed: isKeyedSetting(key),
      });
    }
  });

  it("keys every render setting outside its exclude list, so a new one is keyed by default", () => {
    const engine = resolveConfig();
    const render = {
      fps: { num: 30, den: 1 },
      quality: "high",
      format: "mp4",
      videoFrameFormat: "jpg",
    };
    const key = (changes: object) => segmentCaptureConfig(engine, { ...render, ...changes });
    expect(key({ videoFrameFormat: "png" })).not.toBe(key({}));
    expect(key({ aSettingAddedLater: 1 })).not.toBe(key({}));
    expect(key({ resumeSegments: true, workers: 8 })).toBe(key({}));
  });

  it("keys variables in the order the page receives them", () => {
    const key = (variables: object) => segmentCaptureConfig(resolveConfig(), { variables });
    const palette = { red: "#f00", blue: "#00f" };
    expect(key({ palette: { blue: "#00f", red: "#f00" } })).not.toBe(key({ palette }));
    expect(key({ palette: { ...palette } })).toBe(key({ palette }));
  });

  it("keys the capture-routing switches, which the config reads from the environment once", () => {
    const plain = segmentCaptureConfig(resolveConfig(), {});
    for (const [name, value] of [
      ["HF_CAPTURE_PARALLEL_STREAM", "false"],
      ["HF_DE_PARALLEL_ROUTER", "off"],
      ["HF_DE_SHORT_MIN_FRAMES", "900"],
    ]) {
      vi.stubEnv(name!, value!);
      expect(segmentCaptureConfig(resolveConfig(), {})).not.toBe(plain);
      vi.unstubAllEnvs();
    }
  });

  it("keys the drawElement root-props switch, which the config reads from the environment once", () => {
    vi.stubEnv("HF_FAST_CAPTURE_ROOT_PROPS", "false");
    const rootPropsOff = segmentCaptureConfig(resolveConfig(), {});
    vi.unstubAllEnvs();
    expect(rootPropsOff).not.toBe(segmentCaptureConfig(resolveConfig(), {}));
  });

  it("reads no capture setting that can change pixels from the environment past the config's resolution", () => {
    // Every environment read past resolveConfig, with why it can't change a captured pixel. A new one fails here.
    const readsPastResolution: Record<string, string> = {
      HF_DEBUG_RENDER: "logging",
      HF_DE_PAR_DEBUG: "logging",
      HF_SHADER_POOL_TRACE: "logging",
      PRODUCER_DEBUG_SEEK_DIAGNOSTICS: "logging",
      HYPERFRAMES_DEBUG_GPU_PROBE: "logging",
      npm_package_version: "logging",
      HF_CHROME_MEMORY_SAMPLE_MS: "memory telemetry",
      HF_CHROME_MEMORY_SAMPLER: "memory telemetry",
      HF_FAST_CAPTURE_AUTOALPHA: "retired; only warns that it is ignored",
      KEEP_TEMP: "keeps work files after the render",
      HF_DE_FRAME_TIMEOUT_MS: "a time limit",
      HF_DE_PARALLEL_PHASE_TIMEOUT_MS: "a time limit",
      HF_DE_STALL_MS: "a time limit",
      HF_DE_PARALLEL_STALL_MS: "a time limit",
      PRODUCER_BEGINFRAME_PROBE_TIMEOUT_MS: "a time limit",
      HYPERFRAMES_COMPILE_TIMEOUT_MS: "a time limit",
      HF_DE_BATCH: "how many drawElement frames go in one batch",
      HF_DE_PARALLEL_STREAM:
        "how drawElement frames spread across workers; segments and chunks record their mode",
      HF_DE_PARALLEL_MIN_FRAMES: "when to go parallel",
      HF_DE_PARALLEL_MIN_MEM_MB: "when to go parallel",
      HF_STATIC_DEDUP_VERIFY_PAGES: "how many pages check a static frame",
      HF_TAIL_PROBE_SLOTS: "probe concurrency",
      HF_TRANSITION_RING_DEPTH: "a buffer depth",
      HDR_TRANSFER_CACHE_MAX_BYTES: "a cache size",
      HDR_EXTRACTION_MAX_BYTES_ENV: "a cache size",
      HF_VIDEO_COVERAGE_THRESHOLD: "when missing video frames are reported",
      HF_VIDEO_EXTRACTION_FAILURE_MODE:
        "whether a failed source fails the render; an extracted one is the same",
      HF_VIDEO_EXTRACTION_MAX_RETRIES: "retries of a failed source",
      HF_VIDEO_FRAME_WINDOW: "how many extracted frames stay in memory",
      HF_SEGMENT_FRAMES: "keyed as segmentFrames in the plan hash",
      HF_SEGMENT_BROWSER_RECYCLE: "when a segment gets a fresh browser",
      PRODUCER_LINUX_NVDEC: "a hardware decoder, as VideoToolbox is on macOS",
      CODEX_SANDBOX: "the host's sandbox, like the platform",
      FFMPEG_PATH_ENV: "which binary runs",
      FFPROBE_PATH_ENV: "which binary runs",
      HF_COMPILE_WORKER_ENTRY: "where a worker's code loads from",
      HF_SHADER_WORKER_ENTRY: "where a worker's code loads from",
      GSAP_VENDOR_DIR_ENV: "a copy of the GSAP version the page names",
      HYPERFRAMES_GSAP_BASE_URL: "a copy of the GSAP version the page names",
      PRODUCER_HYPERFRAME_MANIFEST_PATH: "the runtime path the keyed config also holds",
      HYPERFRAMES_CLIENT: "worker sizing in the desktop app",
      PRODUCER_HEALTH_PORT: "a server port",
      PRODUCER_RENDERS_DIR: "where outputs go",
      OPERATOR_RANGES_ENV: "network policy",
      NO_PROXY: "network proxy",
      no_proxy: "network proxy",
      WAYLAND_DISPLAY: "removed from Chrome's environment",
      SystemRoot: "the Windows system folder child processes need",
      HYPERFRAMES_MAX_DOWNLOAD_BYTES: "a download limit",
      HYPERFRAMES_MIN_DOWNLOAD_BYTES_PER_SEC: "a download limit",
      HYPERFRAMES_MAX_DOWNLOAD_MS: "a download limit",
      HYPERFRAMES_DOWNLOAD_MIN_FREE_BYTES: "a download limit",
      name: "integerFromEnv's own read; its callers are read here by name",
      "resolveCaptureOverrides() in renderOrchestrator.ts":
        "a render's one resolution of its caller's config",
      "resolveCaptureOverrides() in plan.ts":
        "a distributed plan's one resolution, which the lock then carries",
    };
    const packages = join(import.meta.dirname, "..", "..", "..", "..");
    const sources = ["engine/src", "producer/src/services"].flatMap((dir) =>
      readdirSync(join(packages, dir), { recursive: true, encoding: "utf8" })
        .filter(
          (file) =>
            /\.ts$/.test(file) && !/\.test\.|test-helpers|__fixtures__|__test_utils__/.test(file),
        )
        .map((file) => join(dir, file))
        .filter((file) => file !== join("engine/src", "config.ts")),
    );
    const envRead =
      /process\.env(?:\.(\w+)|\[\s*["'`]?(\w+)["'`]?\s*\])|\{([^{}]*)\}\s*=\s*process\.env\b|\b(resolveCaptureOverrides)\(|\benv\??\.([A-Z][A-Z0-9_]{2,})\b|\benv\[\s*["'`]([A-Z]\w+)["'`]\s*\]|\b\w*(?:env|Env)\w*\(\s*["'`]([A-Z][A-Z0-9_]+)["'`]/g;
    const reads = sources.flatMap((file) =>
      [...readFileSync(join(packages, file), "utf8").matchAll(envRead)]
        .flatMap((match) =>
          match[3] === undefined
            ? [
                match[1] ??
                  match[2] ??
                  match[5] ??
                  match[6] ??
                  match[7] ??
                  `${match[4]}() in ${basename(file)}`,
              ]
            : match[3].split(",").map((part) => part.split(/[:=]/)[0]!.trim()),
        )
        .filter((name) => name !== "" && !name.startsWith("...") && !name.startsWith("HF_TEST_"))
        .map((name) => ({ file, name })),
    );
    expect(
      reads.filter(({ name }) => !(name in readsPastResolution)).map((r) => `${r.file}: ${r.name}`),
    ).toEqual([]);
    const readNames = new Set(reads.map(({ name }) => name));
    expect(Object.keys(readsPastResolution).filter((name) => !readNames.has(name))).toEqual([]);
  });

  it("does not collide across adjacent field boundaries", () => {
    // The fields are joined; without a separator "ab"+"c" and "a"+"bc" would
    // hash identically and resume across a different composition.
    expect(
      computeSegmentPlanHash({ ...hashInput, compositionHash: "ab", cliVersion: "c0.8.50" }),
    ).not.toBe(computeSegmentPlanHash({ ...hashInput, compositionHash: "abc" }));
  });
});

describe("hashReferencedAssets", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("changes when a referenced file changes in place at the same path", () => {
    dir = mkdtempSync(join(tmpdir(), "hf-assets-"));
    const html = '<img src="swatch.png">';
    writeFileSync(join(dir, "swatch.png"), "red");
    const before = hashReferencedAssets({ htmlDocuments: [html], projectDir: dir });
    writeFileSync(join(dir, "swatch.png"), "blue");
    expect(hashReferencedAssets({ htmlDocuments: [html], projectDir: dir })).not.toBe(before);
    writeFileSync(join(dir, "swatch.png"), "red");
    expect(hashReferencedAssets({ htmlDocuments: [html], projectDir: dir })).toBe(before);
  });

  it("covers css url, srcset, poster, and SVG xlink:href references", () => {
    dir = mkdtempSync(join(tmpdir(), "hf-assets-"));
    writeFileSync(join(dir, "bg.png"), "a");
    writeFileSync(join(dir, "wide.png"), "b");
    writeFileSync(join(dir, "poster.png"), "p");
    writeFileSync(join(dir, "icon.png"), "i");
    const html =
      '<style>.x{background:url(bg.png)}</style><img srcset="wide.png 2x"><video poster="poster.png"></video><svg><image xlink:href="icon.png"></image></svg>';
    const before = hashReferencedAssets({ htmlDocuments: [html], projectDir: dir });
    for (const [name, original, updated] of [
      ["wide.png", "b", "c"],
      ["bg.png", "a", "d"],
      ["poster.png", "p", "q"],
      ["icon.png", "i", "j"],
    ] as const) {
      writeFileSync(join(dir, name), updated);
      expect(hashReferencedAssets({ htmlDocuments: [html], projectDir: dir })).not.toBe(before);
      writeFileSync(join(dir, name), original);
    }
    expect(hashReferencedAssets({ htmlDocuments: [html], projectDir: dir })).toBe(before);
  });

  it("follows url and @import references inside linked stylesheets and handles import cycles", () => {
    dir = mkdtempSync(join(tmpdir(), "hf-assets-"));
    mkdirSync(join(dir, "styles"));
    mkdirSync(join(dir, "images"));
    writeFileSync(join(dir, "images", "bg.png"), "a");
    writeFileSync(join(dir, "images", "nested.png"), "n");
    writeFileSync(
      join(dir, "styles", "inner.css"),
      '@import "s.css";\n.y{background:url(../images/nested.png)}',
    );
    writeFileSync(
      join(dir, "styles", "s.css"),
      '@import "inner.css";\n.x{background:url(../images/bg.png)}',
    );
    const html = '<link rel="stylesheet" href="styles/s.css">';
    const before = hashReferencedAssets({ htmlDocuments: [html], projectDir: dir });
    writeFileSync(join(dir, "images", "bg.png"), "b");
    expect(hashReferencedAssets({ htmlDocuments: [html], projectDir: dir })).not.toBe(before);
    writeFileSync(join(dir, "images", "bg.png"), "a");
    writeFileSync(join(dir, "images", "nested.png"), "m");
    expect(hashReferencedAssets({ htmlDocuments: [html], projectDir: dir })).not.toBe(before);
  });

  it("covers sub-composition HTML, sub-composition relative assets, and external assets", () => {
    dir = mkdtempSync(join(tmpdir(), "hf-assets-"));
    const outside = mkdtempSync(join(tmpdir(), "hf-ext-"));
    onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
    mkdirSync(join(dir, "scenes"));
    writeFileSync(join(dir, "scenes", "panel.png"), "p1");
    const extPath = join(outside, "logo.png");
    writeFileSync(extPath, "e1");
    const baseInput = {
      htmlDocuments: ['<img src="hf-ext/logo.png">'],
      projectDir: dir,
      externalAssets: new Map([["hf-ext/logo.png", extPath]]),
      subCompositions: new Map([["scenes/intro.html", '<img src="panel.png">']]),
    };
    const before = hashReferencedAssets(baseInput);
    writeFileSync(join(dir, "scenes", "panel.png"), "p2");
    expect(hashReferencedAssets(baseInput)).not.toBe(before);
    writeFileSync(join(dir, "scenes", "panel.png"), "p1");
    writeFileSync(extPath, "e2");
    expect(hashReferencedAssets(baseInput)).not.toBe(before);
    writeFileSync(extPath, "e1");
    expect(
      hashReferencedAssets({
        ...baseInput,
        subCompositions: new Map([["scenes/intro.html", '<img src="panel.png"><p>x</p>']]),
      }),
    ).not.toBe(before);
  });

  it("treats directory hrefs safely without throwing", () => {
    dir = mkdtempSync(join(tmpdir(), "hf-assets-"));
    mkdirSync(join(dir, "assets"));
    const html = '<a href="/">home</a><a href="assets/">dir</a>';
    expect(hashReferencedAssets({ htmlDocuments: [html], projectDir: dir })).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });
});

describe("manifest io", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("round-trips and returns null when absent or malformed", () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    expect(readSegmentManifest(dir)).toBeNull();
    const manifest: SegmentManifest = {
      version: 1,
      planHash: "0123456789abcdef",
      totalFrames: 7,
      segmentFrames: 3,
      completed: [
        {
          index: 0,
          startFrame: 0,
          endFrame: 3,
          path: join(dir, "segment_00000.mp4"),
          bytes: 10,
          sha256: "0".repeat(64),
          captureMode: "beginframe",
          launchCaptureMode: "beginframe",
          completedAt: "2026-09-17T00:00:00.000Z",
        },
      ],
    };
    writeSegmentManifest(dir, manifest, null);
    expect(readSegmentManifest(dir)).toEqual(manifest);
    writeFileSync(join(dir, "segments.json"), "{not json");
    expect(readSegmentManifest(dir)).toBeNull();
  });

  it("does not read a manifest written before segments recorded their capture mode", () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    const entry = {
      index: 0,
      startFrame: 0,
      endFrame: 3,
      path: "p",
      bytes: 1,
      sha256: "",
      completedAt: "",
    };
    const manifest = {
      version: 1,
      planHash: "h",
      totalFrames: 3,
      segmentFrames: 3,
      completed: [entry],
    };
    writeFileSync(join(dir, "segments.json"), JSON.stringify(manifest), { mode: 0o600 });
    expect(readSegmentManifest(dir)).toBeNull();
    writeFileSync(
      join(dir, "segments.json"),
      JSON.stringify({
        ...manifest,
        completed: [{ ...entry, captureMode: "screenshot", launchCaptureMode: "screenshot" }],
      }),
      { mode: 0o600 },
    );
    expect(readSegmentManifest(dir)).not.toBeNull();
  });

  it("skips linked manifests even when they contain a valid checkpoint", () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    const copy = join(dir, "copy");
    mkdirSync(copy, { mode: 0o700 });
    const manifest: SegmentManifest = {
      version: 1,
      planHash: "abc",
      totalFrames: 3,
      segmentFrames: 3,
      completed: [],
    };
    writeSegmentManifest(dir, manifest, null);
    const source = join(dir, "segments.json");
    const path = join(copy, "segments.json");
    symlinkSync(source, path);
    expect(readSegmentManifest(copy)).toBeNull();
    rmSync(path);
    linkSync(source, path);
    expect(readSegmentManifest(copy)).toBeNull();
    rmSync(path);
    expect(readSegmentManifest(dir)).toEqual(manifest);
  });

  it("rejects a manifest whose shape is wrong rather than resuming from it", () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    writeFileSync(join(dir, "segments.json"), JSON.stringify({ version: 2, completed: [] }));
    expect(readSegmentManifest(dir)).toBeNull();
    writeFileSync(
      join(dir, "segments.json"),
      JSON.stringify({
        version: 1,
        planHash: "h",
        totalFrames: 3,
        segmentFrames: 3,
        completed: [{ index: 0, startFrame: 0 }],
      }),
    );
    expect(readSegmentManifest(dir)).toBeNull();
  });

  it.skipIf(!process.getuid)("reports an explicitly configured writable cache", () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    const project = join(dir, "project");
    const cache = join(dir, "shared-cache");
    mkdirSync(project, { mode: 0o700 });
    mkdirSync(cache);
    chmodSync(cache, 0o770);
    vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
    try {
      expect(() => segmentDirFor(project, "abc")).toThrow("can be changed by another user account");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("only finds checkpoints from the local cache for the same project", () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    const project = join(dir, "project");
    const copy = join(dir, "copy");
    mkdirSync(project, { mode: 0o700 });
    mkdirSync(copy, { mode: 0o700 });
    vi.stubEnv("HYPERFRAMES_CACHE_DIR", join(dir, "cache-a"));
    try {
      const checkpoint = segmentDirFor(project, "abc");
      const manifest: SegmentManifest = {
        version: 1,
        planHash: "abc",
        totalFrames: 3,
        segmentFrames: 3,
        completed: [],
      };
      writeSegmentManifest(checkpoint, manifest, null);
      expect(readSegmentManifest(segmentDirFor(project, "abc"))).toEqual(manifest);
      expect(readSegmentManifest(segmentDirFor(copy, "abc"))).toBeNull();
      cpSync(checkpoint, join(project, "renders", ".hf-segments", "abc"), { recursive: true });
      vi.stubEnv("HYPERFRAMES_CACHE_DIR", join(dir, "cache-b"));
      expect(readSegmentManifest(segmentDirFor(project, "abc"))).toBeNull();
      vi.stubEnv("HYPERFRAMES_CACHE_DIR", join(project, "cache"));
      expect(() => segmentDirFor(project, "abc")).toThrow("outside the project");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("validateCompletedSegments", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const XX_SHA256 = createHash("sha256").update("xx").digest("hex");
  const entry = (
    index: number,
    bytes = 2,
    captureMode: SegmentManifestEntry["captureMode"] = "beginframe",
    launchCaptureMode: SegmentManifestEntry["launchCaptureMode"] = captureMode,
  ): SegmentManifestEntry => ({
    index,
    startFrame: index * 3,
    endFrame: index * 3 + 3,
    path: segmentOutputPath(dir, index, ".mp4"),
    bytes,
    sha256: XX_SHA256,
    captureMode,
    launchCaptureMode,
    completedAt: "",
  });
  const KEY = Buffer.alloc(32, 1);
  /** Written and read back the way a render does, so it carries a real signature. */
  const manifestOf = (
    completed: SegmentManifestEntry[],
    options: { totalFrames?: number; planHash?: string; key?: Buffer | null } = {},
  ): SegmentManifest => {
    const { totalFrames = completed.length * 3, planHash = "h", key = KEY } = options;
    writeSegmentManifest(
      dir,
      { version: 1, planHash, totalFrames, segmentFrames: 3, completed },
      key,
    );
    const written = readSegmentManifest(dir);
    if (!written) throw new Error("manifest did not round-trip");
    return written;
  };
  const check = (
    totalFrames: number,
    probeFrames: (path: string) => Promise<number | null>,
    expectedHash = "h",
  ) => ({
    expectedHash,
    segmentDir: dir,
    containerExtension: ".mp4",
    totalFrames,
    segmentFrames: 3,
    key: KEY,
    probeFrames,
  });
  const reuses = async (manifest: SegmentManifest, totalFrames: number) =>
    (
      await validateCompletedSegments(
        manifest,
        check(totalFrames, async () => 3),
      )
    ).size;

  it("checks its own copy of an adopted segment, so a later write to the cached file can't reach it", async () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    const earlier = join(dir, "run-earlier");
    const runDir = join(dir, "run-mine");
    mkdirSync(earlier);
    mkdirSync(runDir);
    const cached = { ...entry(0), path: segmentOutputPath(earlier, 0, ".mp4") };
    const outside = { ...entry(1), path: join(tmpdir(), "outside-the-cache.mp4") };
    writeFileSync(cached.path, "xx");
    const adopted = adoptSegments(manifestOf([cached, outside]), dir, runDir, ".mp4");
    writeFileSync(cached.path, "yy");
    expect(readdirSync(runDir)).toEqual(["segment_00000.mp4"]);
    const reused = await validateCompletedSegments(adopted, {
      ...check(6, async () => 3),
      segmentDir: runDir,
    });
    expect([...reused]).toEqual([0]);
  });

  it("treats a checkpoint replaced by a directory as a cache miss, never an error", async () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    const earlier = join(dir, "run-earlier");
    const runDir = join(dir, "run-mine");
    mkdirSync(runDir);
    const stale = { ...entry(0), path: segmentOutputPath(earlier, 0, ".mp4") };
    mkdirSync(stale.path, { recursive: true });
    const adopted = adoptSegments(manifestOf([stale]), dir, runDir, ".mp4");
    expect(readdirSync(runDir)).toEqual([]);
    const reused = await validateCompletedSegments(adopted, {
      ...check(3, async () => 3),
      segmentDir: runDir,
    });
    expect([...reused]).toEqual([]);
  });

  it("keeps only segments whose file exists and whose frame count matches", async () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    const ok = segmentOutputPath(dir, 0, ".mp4");
    const short = segmentOutputPath(dir, 1, ".mp4");
    writeFileSync(ok, "xx");
    writeFileSync(short, "xx");
    const manifest = manifestOf([entry(0), entry(1), entry(2)]);
    const probe = async (p: string) => (p === ok ? 3 : p === short ? 2 : null);
    expect([...(await validateCompletedSegments(manifest, check(9, probe)))]).toEqual([0]);
  });

  it("rejects completed segments when the resolved container changes", async () => {
    // Same codec and options, only the container differs: the old .mp4
    // segments must not be reused for a .mov render.
    dir = mkdtempSync(join(tmpdir(), "hf-seg-container-"));
    writeFileSync(segmentOutputPath(dir, 0, ".mp4"), "xx");
    const planHash = computeSegmentPlanHash(hashInput);
    const manifest = manifestOf([entry(0)], { planHash });
    expect(
      (
        await validateCompletedSegments(
          manifest,
          check(3, async () => 3, planHash),
        )
      ).size,
    ).toBe(1);
    const changed = computeSegmentPlanHash({ ...hashInput, containerExtension: ".webm" });
    expect(
      (
        await validateCompletedSegments(
          manifest,
          check(3, async () => 3, changed),
        )
      ).size,
    ).toBe(0);
  });

  it("rejects a segment whose size no longer matches the manifest", async () => {
    // A half-written file from a kill can still exist and still probe; the
    // recorded size is what proves it is the same file that was finished.
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    writeFileSync(segmentOutputPath(dir, 0, ".mp4"), "x");
    const manifest = manifestOf([entry(0, 999)]);
    expect(await reuses(manifest, 3)).toBe(0);
  });

  it("a resume whose segment files were removed after a join captures them again rather than failing", async () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    // The manifest still lists them, but the join deleted the files.
    const manifest = manifestOf([entry(0), entry(1)]);
    let probed = 0;
    const probe = async () => {
      probed += 1;
      return 3;
    };
    expect((await validateCompletedSegments(manifest, check(6, probe))).size).toBe(0);
    expect(probed).toBe(0);
  });

  it("skips nothing when the plan hash differs", async () => {
    // The entry is otherwise perfectly reusable — present, right size, right
    // frame count — so only the hash check can reject it. With an empty
    // `completed` list this assertion would pass with the check deleted.
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    writeFileSync(segmentOutputPath(dir, 0, ".mp4"), "xx");
    const manifest = manifestOf([entry(0)], { planHash: "old" });
    const probe = async () => 3;
    expect((await validateCompletedSegments(manifest, check(3, probe, "old"))).size).toBe(1);
    expect((await validateCompletedSegments(manifest, check(3, probe, "new"))).size).toBe(0);
  });

  it("never opens the paths a manifest names, only the segment files the join reads", async () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    // A file that would pass every check if the manifest's own path were trusted.
    const elsewhere = join(dir, "elsewhere.mp4");
    writeFileSync(elsewhere, "xx");
    const named = [elsewhere, "/etc/hosts", "\\\\host\\share\\segment.mp4"];
    for (const index of named.keys()) writeFileSync(segmentOutputPath(dir, index, ".mp4"), "xx");
    const manifest = manifestOf(named.map((path, index) => ({ ...entry(index), path })));
    const probed: string[] = [];
    const probe = async (path: string) => {
      probed.push(path);
      return 3;
    };
    expect((await validateCompletedSegments(manifest, check(9, probe))).size).toBe(0);
    expect(probed).toEqual([]);
  });

  it("re-captures a segment file that is a link, even to a finished segment", async () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    const target = join(dir, "real.mp4");
    writeFileSync(target, "xx");
    symlinkSync(target, segmentOutputPath(dir, 0, ".mp4"));
    const manifest = manifestOf([entry(0)]);
    expect(await reuses(manifest, 3)).toBe(0);
  });

  it("rejects a hard-linked segment before probing it", async () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    const path = segmentOutputPath(dir, 0, ".mp4");
    writeFileSync(path, "xx");
    const manifest = manifestOf([entry(0)]);
    linkSync(path, join(dir, "second-name.mp4"));
    const probe = vi.fn(async () => 3);
    expect((await validateCompletedSegments(manifest, check(3, probe))).size).toBe(0);
    expect(probe).not.toHaveBeenCalled();
  });

  it("ignores entries for segments this plan does not have", async () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    for (const index of [0, 1, 5]) writeFileSync(segmentOutputPath(dir, index, ".mp4"), "xx");
    const shifted = { ...entry(1), startFrame: 2, endFrame: 5 };
    const manifest = manifestOf([entry(0), shifted, entry(5), { ...entry(0), index: 0.5 }], {
      totalFrames: 6,
    });
    const probe = async () => 3;
    expect([...(await validateCompletedSegments(manifest, check(6, probe)))]).toEqual([0]);
  });
  it("reuses segments only from a manifest this user signed", async () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    writeFileSync(segmentOutputPath(dir, 0, ".mp4"), "xx");
    expect(await reuses(manifestOf([entry(0)]), 3)).toBe(1);
    // Copied from another user or machine, or written by hand without a signature.
    expect(await reuses(manifestOf([entry(0)], { key: Buffer.alloc(32, 2) }), 3)).toBe(0);
    expect(await reuses(manifestOf([entry(0)], { key: null }), 3)).toBe(0);
  });

  it("rejects a signed manifest whose entries were edited afterwards", async () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    writeFileSync(segmentOutputPath(dir, 0, ".mp4"), "xx");
    const signed = manifestOf([entry(0, 3)]);
    expect(await reuses({ ...signed, completed: [entry(0, 2)] }, 3)).toBe(0);
  });

  it("reuses nothing when the finished segments were captured in different modes", async () => {
    // A worker whose BeginFrame check failed captured its segment in screenshot mode alone.
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    writeFileSync(segmentOutputPath(dir, 0, ".mp4"), "xx");
    writeFileSync(segmentOutputPath(dir, 1, ".mp4"), "xx");
    expect(await reuses(manifestOf([entry(0), entry(1, 2, "screenshot")]), 6)).toBe(0);
    expect(await reuses(manifestOf([entry(0), entry(1)]), 6)).toBe(2);
  });

  it("reuses nothing when drawElement segments launched in different modes", async () => {
    // drawElement drives the compositor with BeginFrame only in a browser that launched with it.
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    writeFileSync(segmentOutputPath(dir, 0, ".mp4"), "xx");
    writeFileSync(segmentOutputPath(dir, 1, ".mp4"), "xx");
    const drawElement = (index: number, launch: "beginframe" | "screenshot") =>
      entry(index, 2, "drawelement", launch);
    expect(
      await reuses(manifestOf([drawElement(0, "beginframe"), drawElement(1, "screenshot")]), 6),
    ).toBe(0);
    expect(
      await reuses(manifestOf([drawElement(0, "screenshot"), drawElement(1, "screenshot")]), 6),
    ).toBe(2);
  });

  it("does not read a signed manifest whose capture mode it does not know", async () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    writeFileSync(segmentOutputPath(dir, 0, ".mp4"), "xx");
    const future = { ...entry(0), captureMode: "webgpu" } as unknown as SegmentManifestEntry;
    writeSegmentManifest(
      dir,
      { version: 1, planHash: "h", totalFrames: 3, segmentFrames: 3, completed: [future] },
      KEY,
    );
    expect(readSegmentManifest(dir)).toBeNull();
  });

  it("does not read a capture mode that is not a string", () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    const wrapped = { ...entry(0), captureMode: ["screenshot"] } as unknown as SegmentManifestEntry;
    writeSegmentManifest(
      dir,
      { version: 1, planHash: "h", totalFrames: 3, segmentFrames: 3, completed: [wrapped] },
      KEY,
    );
    expect(readSegmentManifest(dir)).toBeNull();
  });

  it("rejects a manifest whose recorded launch mode was edited after signing", async () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    writeFileSync(segmentOutputPath(dir, 0, ".mp4"), "xx");
    const signed = manifestOf([entry(0, 2, "drawelement", "screenshot")]);
    expect(
      await reuses({ ...signed, completed: [entry(0, 2, "drawelement", "beginframe")] }, 3),
    ).toBe(0);
  });

  it("rejects a manifest whose recorded capture mode was edited after signing", async () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    writeFileSync(segmentOutputPath(dir, 0, ".mp4"), "xx");
    const signed = manifestOf([entry(0, 2, "screenshot")]);
    expect(await reuses({ ...signed, completed: [entry(0)] }, 3)).toBe(0);
  });

  it("re-captures a segment replaced by a different file of the same size, without probing it", async () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    writeFileSync(segmentOutputPath(dir, 0, ".mp4"), "xx");
    const manifest = manifestOf([entry(0)]);
    expect(await reuses(manifest, 3)).toBe(1);
    writeFileSync(segmentOutputPath(dir, 0, ".mp4"), "yy");
    let probed = 0;
    const probe = async () => {
      probed += 1;
      return 3;
    };
    expect((await validateCompletedSegments(manifest, check(3, probe))).size).toBe(0);
    expect(probed).toBe(0);
  });

  it.skipIf(!process.getuid || process.getuid() === 0)(
    "recaptures an unreadable segment and still validates the next checkpoint",
    async () => {
      dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
      const unreadable = segmentOutputPath(dir, 0, ".mp4");
      const readable = segmentOutputPath(dir, 1, ".mp4");
      writeFileSync(unreadable, "xx");
      writeFileSync(readable, "xx");
      const manifest = manifestOf([entry(0), entry(1)]);
      chmodSync(unreadable, 0o000);
      const probe = vi.fn(async (_path: string) => 3);
      expect([...(await validateCompletedSegments(manifest, check(6, probe)))]).toEqual([1]);
      expect(probe.mock.calls).toEqual([[readable]]);
    },
  );

  it("hashes a segment file's contents", async () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    writeFileSync(segmentOutputPath(dir, 0, ".mp4"), "xx");
    expect(await hashSegmentFile(segmentOutputPath(dir, 0, ".mp4"))).toBe(XX_SHA256);
  });

  it("reuses nothing when this user has no key", async () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    writeFileSync(segmentOutputPath(dir, 0, ".mp4"), "xx");
    const noKey = { ...check(3, async () => 3), key: null };
    expect((await validateCompletedSegments(manifestOf([entry(0)]), noKey)).size).toBe(0);
  });

  // fails without the fix: validateCompletedSegments ignores signal and probes every segment.
  it("stops probing remaining segments once check.signal aborts", async () => {
    dir = mkdtempSync(join(tmpdir(), "hf-seg-"));
    for (const index of [0, 1, 2]) writeFileSync(segmentOutputPath(dir, index, ".mp4"), "xx");
    const manifest = manifestOf([entry(0), entry(1), entry(2)]);
    const cancel = new AbortController();
    const probe = vi.fn(async (_path: string) => {
      cancel.abort();
      return null;
    });
    const reused = await validateCompletedSegments(manifest, {
      ...check(9, probe),
      signal: cancel.signal,
    });
    expect(reused.size).toBe(0);
    expect(probe).toHaveBeenCalledTimes(1);
  });
});

describe("segmentManifestKey", () => {
  it("derives one stable key from this user's preview token, distinct from the token", () => {
    const home = mkdtempSync(join(tmpdir(), "hf-seg-home-"));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    for (const name of ["HOME", "USERPROFILE", "LOCALAPPDATA"]) vi.stubEnv(name, home);
    onTestFinished(() => vi.unstubAllEnvs());

    const key = segmentManifestKey();
    const token = previewToken();
    expect(token).not.toBeNull();
    expect(key?.length).toBe(32);
    expect(segmentManifestKey()).toEqual(key);
    expect(key?.toString("hex")).not.toBe(token);
    expect(segmentManifestKey("ab".repeat(32))).not.toEqual(key);
  });

  it("is null without a preview token", () => {
    expect(segmentManifestKey(null)).toBeNull();
  });
});

describe("probeSegmentFrameCount", () => {
  it("derives the count from duration and fps", async () => {
    const probe = async () => ({ videoStreamDurationSeconds: 50, fps: 30 });
    expect(await probeSegmentFrameCount("/s.mp4", probe)).toBe(1500);
  });

  it("returns null for anything it cannot trust, rather than a wrong count", async () => {
    // Each of these would otherwise produce a number that could match the
    // slice length by accident and let a bad segment be reused.
    expect(
      await probeSegmentFrameCount("/s.mp4", async () => ({
        videoStreamDurationSeconds: Number.NaN,
        fps: 30,
      })),
    ).toBeNull();
    expect(
      await probeSegmentFrameCount("/s.mp4", async () => ({
        videoStreamDurationSeconds: 50,
        fps: 0,
      })),
    ).toBeNull();
    expect(
      await probeSegmentFrameCount("/s.mp4", async () => {
        throw new Error("not a media file");
      }),
    ).toBeNull();
  });

  it("detects a truncated segment through its shorter duration", async () => {
    const probe = async () => ({ videoStreamDurationSeconds: 33.3, fps: 30 });
    expect(await probeSegmentFrameCount("/s.mp4", probe)).not.toBe(1500);
  });
});
