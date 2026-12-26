/**
 * Tests for the `snapshotRuntimeEnv` helper that backs the
 * `LockedRenderConfig.runtimeEnv` field.
 */

import { describe, expect, it } from "bun:test";
import {
  applyRuntimeEnvSnapshot,
  RUNTIME_ENV_PREFIXES,
  snapshotRuntimeEnv,
} from "./runtimeEnvSnapshot.js";

describe("snapshotRuntimeEnv", () => {
  it("captures PRODUCER_RUNTIME_* keys", () => {
    const env = {
      PRODUCER_RUNTIME_RENDER_SEEK_MODE: "strict-boundary",
      PRODUCER_RUNTIME_RENDER_SEEK_OFFSET_FRACTION: "0.5",
    };
    expect(snapshotRuntimeEnv(env)).toEqual({
      PRODUCER_RUNTIME_RENDER_SEEK_MODE: "strict-boundary",
      PRODUCER_RUNTIME_RENDER_SEEK_OFFSET_FRACTION: "0.5",
    });
  });

  it("captures PRODUCER_RENDER_* keys", () => {
    const env = {
      PRODUCER_RENDER_SEEK_STEP: "0.008",
    };
    expect(snapshotRuntimeEnv(env)).toEqual({
      PRODUCER_RENDER_SEEK_STEP: "0.008",
    });
  });

  it("captures both prefix families in a single snapshot", () => {
    const env = {
      PRODUCER_RUNTIME_RENDER_SEEK_MODE: "strict-boundary",
      PRODUCER_RENDER_SEEK_STEP: "0.008",
    };
    expect(snapshotRuntimeEnv(env)).toEqual({
      PRODUCER_RUNTIME_RENDER_SEEK_MODE: "strict-boundary",
      PRODUCER_RENDER_SEEK_STEP: "0.008",
    });
  });

  it("ignores keys that don't match either prefix", () => {
    const env = {
      PRODUCER_RUNTIME_RENDER_SEEK_MODE: "strict-boundary",
      HOME: "/home/ci",
      PATH: "/usr/bin:/bin",
      NODE_ENV: "production",
      // Off-by-one prefix variants — must NOT be captured.
      PRODUCER_RUNTIM_FOO: "x",
      PRODUCER_RENDR_BAR: "y",
      PRODUCER_DEBUG_SEEK_DIAGNOSTICS: "true",
    };
    const snapshot = snapshotRuntimeEnv(env);
    expect(snapshot).toEqual({
      PRODUCER_RUNTIME_RENDER_SEEK_MODE: "strict-boundary",
    });
    expect(Object.keys(snapshot)).toHaveLength(1);
  });

  it("skips keys whose value is undefined", () => {
    const env = {
      PRODUCER_RUNTIME_RENDER_SEEK_MODE: "strict-boundary",
      PRODUCER_RUNTIME_OTHER: undefined,
    };
    expect(snapshotRuntimeEnv(env)).toEqual({
      PRODUCER_RUNTIME_RENDER_SEEK_MODE: "strict-boundary",
    });
  });

  it("returns an empty object when no keys match", () => {
    expect(snapshotRuntimeEnv({ HOME: "/home/ci", PATH: "/usr/bin" })).toEqual({});
  });

  it("returns a NEW object each call (no live reference to process.env)", () => {
    const env = { PRODUCER_RUNTIME_X: "v1" };
    const first = snapshotRuntimeEnv(env);
    env.PRODUCER_RUNTIME_X = "v2";
    const second = snapshotRuntimeEnv(env);
    expect(first.PRODUCER_RUNTIME_X).toBe("v1");
    expect(second.PRODUCER_RUNTIME_X).toBe("v2");
    expect(first).not.toBe(second);
  });

  it("defaults to process.env when no argument is passed", () => {
    const key = `PRODUCER_RUNTIME_FREEZEPLAN_TEST_${Date.now()}`;
    const sentinel = "freezeplan-test-value";
    process.env[key] = sentinel;
    try {
      const snapshot = snapshotRuntimeEnv();
      expect(snapshot[key]).toBe(sentinel);
    } finally {
      delete process.env[key];
    }
  });
});

describe("applyRuntimeEnvSnapshot", () => {
  it("filters by RUNTIME_ENV_PREFIXES — refuses arbitrary keys", () => {
    const env: Record<string, string | undefined> = {};
    applyRuntimeEnvSnapshot(
      {
        PRODUCER_RUNTIME_OK: "ok",
        // A poisoned planDir could include `PATH` or `LD_PRELOAD`;
        // the apply-side filter must drop them.
        PATH: "/evil/bin",
        ARBITRARY_KEY: "x",
      },
      env,
    );
    expect(env.PRODUCER_RUNTIME_OK).toBe("ok");
    expect(env.PATH).toBeUndefined();
    expect(env.ARBITRARY_KEY).toBeUndefined();
  });

  it("restore() reverts touched keys and only those keys", () => {
    const env: Record<string, string | undefined> = {
      PRODUCER_RUNTIME_PREEXISTING: "host-value",
      PRODUCER_RENDER_NEW: undefined,
      HOST_UNRELATED: "stays",
    };
    const { restore } = applyRuntimeEnvSnapshot(
      {
        PRODUCER_RUNTIME_PREEXISTING: "snapshot-value",
        PRODUCER_RENDER_NEW: "snapshot-new",
      },
      env,
    );
    expect(env.PRODUCER_RUNTIME_PREEXISTING).toBe("snapshot-value");
    expect(env.PRODUCER_RENDER_NEW).toBe("snapshot-new");

    restore();
    // Pre-existing key returns to its host value; previously-undefined
    // key is deleted (not left as the snapshot value).
    expect(env.PRODUCER_RUNTIME_PREEXISTING).toBe("host-value");
    expect(env.PRODUCER_RENDER_NEW).toBeUndefined();
    // Unrelated keys are untouched at apply time AND at restore time.
    expect(env.HOST_UNRELATED).toBe("stays");
  });

  it("restore() is safe to call multiple times", () => {
    const env: Record<string, string | undefined> = {};
    const { restore } = applyRuntimeEnvSnapshot({ PRODUCER_RUNTIME_X: "y" }, env);
    restore();
    expect(env.PRODUCER_RUNTIME_X).toBeUndefined();
    // Second restore is a no-op (no entries to revert).
    expect(() => restore()).not.toThrow();
    expect(env.PRODUCER_RUNTIME_X).toBeUndefined();
  });
});

// One variable from every other PRODUCER_ family the producer and engine read: none of them is a chunk worker's.
const OTHER_PRODUCER_SETTINGS = [
  "PRODUCER_ALLOWED_HOSTS",
  "PRODUCER_ALLOW_DEBUG",
  "PRODUCER_AUDIO_GAIN",
  "PRODUCER_AUTH_TOKEN",
  "PRODUCER_BEGINFRAME_PROBE_TIMEOUT_MS",
  "PRODUCER_BROWSER_GPU_MODE",
  "PRODUCER_CHUNK_SIZE_FRAMES",
  "PRODUCER_CORES_PER_WORKER",
  "PRODUCER_DEBUG_SEEK_DIAGNOSTICS",
  "PRODUCER_DIR",
  "PRODUCER_DISABLE_GPU",
  "PRODUCER_ENABLE_BROWSER_POOL",
  "PRODUCER_EXPECTED_CHROMIUM_MAJOR",
  "PRODUCER_EXPERIMENTAL_FAST_CAPTURE",
  "PRODUCER_FILE_NAMES_IN_ERRORS",
  "PRODUCER_FORCE_SCREENSHOT",
  "PRODUCER_FRAME_DATA_URI_CACHE_BYTES_MB",
  "PRODUCER_HDR_AUTO_DETECT",
  "PRODUCER_HEADLESS_SHELL_PATH",
  "PRODUCER_HEALTH_PORT",
  "PRODUCER_HOST",
  "PRODUCER_HYPERFRAME_MANIFEST_PATH",
  "PRODUCER_LARGE_RENDER_THRESHOLD",
  "PRODUCER_LINUX_NVDEC",
  "PRODUCER_LOW_MEMORY_MODE",
  "PRODUCER_MAX_CONCURRENT_RENDERS",
  "PRODUCER_MIN_PARALLEL_FRAMES",
  "PRODUCER_NON_PUBLIC_CIDRS",
  "PRODUCER_OUTPUT_ARTIFACT_TTL_MS",
  "PRODUCER_PAGE_NAVIGATION_TIMEOUT_MS",
  "PRODUCER_PARITY_ELAPSED_MS",
  "PRODUCER_PERF_BASELINE_PATH",
  "PRODUCER_PLAYER_READY_TIMEOUT_MS",
  "PRODUCER_PORT",
  "PRODUCER_PROJECTS_DIR",
  "PRODUCER_PUPPETEER_LAUNCH_TIMEOUT_MS",
  "PRODUCER_RENDERS_DIR",
  "PRODUCER_RESTRICT_PAGE_NETWORK",
  "PRODUCER_STREAMING_ENCODE_DURATION_CAP_ENABLED",
  "PRODUCER_TMP_PROJECT_DIR",
  "PRODUCER_VERIFY_HYPERFRAME_RUNTIME",
  "PRODUCER_VP9_CPU_USED",
  "PRODUCER_WINDOWS_BEGINFRAME",
];

describe("the runtime env allowlist", () => {
  it("is exactly the two families a plan's writer and its chunk workers agree on", () => {
    expect(RUNTIME_ENV_PREFIXES).toEqual(["PRODUCER_RUNTIME_", "PRODUCER_RENDER_"]);
  });

  it("snapshots and applies the two runtime families and none of the producer's other settings", () => {
    const kept = ["PRODUCER_RENDER_SEEK_STEP", "PRODUCER_RUNTIME_RENDER_SEEK_MODE"];
    const env = Object.fromEntries([...OTHER_PRODUCER_SETTINGS, ...kept].map((key) => [key, "1"]));
    expect(Object.keys(snapshotRuntimeEnv(env)).sort()).toEqual(kept);
    const applied: Record<string, string | undefined> = {};
    applyRuntimeEnvSnapshot(env, applied);
    expect(Object.keys(applied).sort()).toEqual(kept);
  });
});
