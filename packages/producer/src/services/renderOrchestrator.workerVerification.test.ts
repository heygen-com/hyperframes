import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, type CaptureOptions } from "@hyperframes/engine";
import { expect, it, vi } from "vitest";
import {
  captureFrame,
  initializeSession,
  closeCaptureSession,
} from "../../../engine/src/services/frameCapture.js";
import { comparePictures } from "../../../engine/src/utils/psnr.js";
import { measureCaptureFrameBytes } from "./render/stages/captureStage.js";
import { executeDiskCaptureWithAdaptiveRetry } from "./renderOrchestrator.js";

vi.mock("../../../engine/src/services/systemMemory.js", async (original) => ({
  ...(await original<typeof import("../../../engine/src/services/systemMemory.js")>()),
  getSystemTotalMb: () => 24_000,
}));
vi.mock("../../../engine/src/services/frameCapture.js", async (original) => ({
  ...(await original<typeof import("../../../engine/src/services/frameCapture.js")>()),
  createCaptureSession: async (_url: string, outputDir: string, options: CaptureOptions) => ({
    outputDir,
    options,
    captureMode: "drawelement",
    deVerifyFrames: new Map(),
    browserConsoleBuffer: [],
  }),
  initializeSession: vi.fn(),
  closeCaptureSession: vi.fn(async () => {}),
  captureFrame: vi.fn(),
  getCapturePerfSummary: () => undefined,
}));
vi.mock("../../../engine/src/utils/psnr.js", async (original) => ({
  ...(await original<typeof import("../../../engine/src/utils/psnr.js")>()),
  comparePictures: vi.fn(),
}));

function capturePool(
  workDir: string,
  framesDir: string,
  openAttempt: () => AbortSignal,
  totalFrames = 4,
  initialWorkerCount = 2,
) {
  return executeDiskCaptureWithAdaptiveRetry({
    serverUrl: "http://localhost:0",
    workDir,
    framesDir,
    totalFrames,
    initialWorkerCount,
    allowRetry: true,
    frameExt: "jpg",
    captureOptions: { width: 320, height: 180, fps: { num: 30, den: 1 } },
    createBeforeCaptureHook: () => null,
    cfg: { ...DEFAULT_CONFIG, browserGpuMode: "hardware", useDrawElement: true },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    dedupPerfs: [],
    knownBrowserRssMb: 1,
    knownSoftwareGpuVerified: true,
    openAttempt,
  });
}

it.each([
  { landed: 0, message: "Runtime.callFunctionOn timed out", failThrough: 1 },
  { landed: 1, message: "Runtime.callFunctionOn timed out", failThrough: 1 },
  { landed: 0, message: "Target closed", failThrough: 2 },
  { landed: 1, message: "Target closed", failThrough: 2 },
])(
  "handles $message with $landed landed frames per unfinished worker",
  async ({ landed, message, failThrough }) => {
    const workDir = mkdtempSync(join(tmpdir(), "hf-worker-timeout-"));
    const framesDir = join(workDir, "frames");
    let attempt = 0;
    const checked: string[] = [];
    const discarded: string[] = [];
    vi.mocked(comparePictures).mockImplementation(async (bytes) => {
      checked.push(bytes.toString());
      return { db: Infinity, worstAreaDb: Infinity };
    });
    vi.mocked(captureFrame).mockImplementation(async (session, frameIndex, time) => {
      if (attempt <= failThrough && frameIndex % 2 === landed) {
        throw new Error(message);
      }
      const path = join(session.outputDir, `frame_${String(frameIndex).padStart(6, "0")}.jpg`);
      if (attempt <= failThrough) discarded.push(path);
      session.deVerifyFrames?.set(frameIndex, Buffer.from("truth"));
      writeFileSync(path, `attempt-${attempt}-frame-${frameIndex}`);
      return { frameIndex, path, time, captureTimeMs: 1 };
    });
    try {
      const result = capturePool(workDir, framesDir, () => {
        attempt++;
        return new AbortController().signal;
      });
      if (landed === 0) {
        await expect(result).rejects.toThrow(message);
        expect(attempt).toBe(failThrough);
        expect(checked).toEqual([]);
        return;
      }
      expect(
        (await result).map(({ workers, frameCount, reason }) => [workers, frameCount, reason]),
      ).toEqual([
        [2, 4, "initial"],
        ...(message === "Target closed" ? [[2, 4, "transient-retry"]] : []),
        [1, 4, "retry"],
      ]);
      expect(discarded.filter((path) => existsSync(path))).toEqual([]);
      expect(checked).toEqual(
        [0, 1, 2, 3].map((frame) => `attempt-${failThrough + 1}-frame-${frame}`),
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);

it.each(["drawelement", "screenshot"] as const)(
  "retries a stopped %s pool in parallel and keeps only frames that need no further check",
  async (mode) => {
    const workDir = mkdtempSync(join(tmpdir(), "hf-pool-retry-"));
    const framesDir = join(workDir, "frames");
    let attempt = 0;
    const retries = new Map<string, number[]>();
    vi.mocked(comparePictures).mockResolvedValue({ db: Infinity, worstAreaDb: Infinity });
    vi.mocked(captureFrame).mockImplementation(async (session, frameIndex, time) => {
      if (attempt === 1 && frameIndex % 10 === 5)
        throw new Error("Runtime.callFunctionOn timed out");
      session.captureMode = mode;
      if (attempt > 1) {
        const frames = retries.get(session.outputDir) ?? [];
        frames.push(frameIndex);
        retries.set(session.outputDir, frames);
      }
      const path = join(session.outputDir, `frame_${String(frameIndex).padStart(6, "0")}.jpg`);
      if (mode === "drawelement") session.deVerifyFrames?.set(frameIndex, Buffer.from("truth"));
      writeFileSync(path, `attempt-${attempt}-frame-${frameIndex}`);
      return { frameIndex, path, time, captureTimeMs: 1 };
    });
    try {
      const result = await capturePool(
        workDir,
        framesDir,
        () => {
          attempt++;
          return new AbortController().signal;
        },
        40,
        4,
      );
      expect(result[1]?.workers).toBe(2);
      const retried = [...retries.values()].flat().sort((a, b) => a - b);
      const all = Array.from({ length: 40 }, (_, i) => i);
      if (mode === "drawelement") {
        expect(retried).toEqual(all);
        expect([...retries.values()].map((frames) => frames.length)).toEqual([20, 20]);
      } else {
        expect(retried).not.toContain(0);
        expect(readFileSync(join(framesDir, "frame_000000.jpg"), "utf8")).toBe("attempt-1-frame-0");
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);

it("releases rejected worker files before the screenshot retry samples disk usage", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "hf-worker-rejected-"));
  const framesDir = join(workDir, "frames");
  vi.mocked(comparePictures).mockResolvedValue({ db: 1, worstAreaDb: Infinity });
  vi.mocked(captureFrame).mockImplementation(async (session, frameIndex, time) => {
    const path = join(session.outputDir, `frame_${String(frameIndex).padStart(6, "0")}.jpg`);
    session.deVerifyFrames?.set(frameIndex, Buffer.from("truth"));
    writeFileSync(path, "damaged");
    return { frameIndex, path, time, captureTimeMs: 1 };
  });
  try {
    await expect(
      capturePool(workDir, framesDir, () => new AbortController().signal),
    ).rejects.toThrow("self-verify failed");
    expect(measureCaptureFrameBytes(workDir, framesDir)).toBe(0);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

it("samples only the active pool and merged frames if an older attempt could not be removed", () => {
  const workDir = mkdtempSync(join(tmpdir(), "hf-worker-sample-"));
  const framesDir = join(workDir, "frames");
  const active = join(workDir, "capture-attempt-2", "retry-1-batch-0-worker-0");
  try {
    for (const dir of [framesDir, active, join(workDir, "capture-attempt-1", "worker-0")]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "frame_000000.jpg"), Buffer.alloc(dir === active ? 500 : 100));
    }
    expect(measureCaptureFrameBytes(workDir, framesDir, [active])).toBe(600);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

it.each(["memory", "timeout", "browser"])(
  "rechecks the unfinished worker's frames after a %s stop on its last frame",
  async (stop) => {
    const workDir = mkdtempSync(join(tmpdir(), "hf-worker-check-"));
    const framesDir = join(workDir, "frames");
    const captured: number[] = [];
    const checked: string[] = [];
    const controller = new AbortController();
    let checking!: () => void;
    const firstCheck = new Promise<void>((resolve) => (checking = resolve));
    let resume!: () => void;
    const stopped = new Promise<void>((resolve) => (resume = resolve));
    vi.mocked(comparePictures).mockImplementation(async (bytes) => {
      checked.push(bytes.toString());
      checking();
      await stopped;
      const db = bytes.toString() === "damaged-frame" ? 1 : Infinity;
      return { db, worstAreaDb: Infinity };
    });
    vi.mocked(captureFrame).mockImplementation(async (session, frameIndex, time) => {
      const first = !captured.includes(frameIndex);
      captured.push(frameIndex);
      const path = join(session.outputDir, `frame_${String(frameIndex).padStart(6, "0")}.jpg`);
      session.deVerifyFrames?.set(frameIndex, Buffer.from("truth"));
      writeFileSync(
        path,
        first && frameIndex === 2 ? "damaged-frame" : `clean-frame-${frameIndex}`,
      );
      if (first && frameIndex === 3) {
        // Keep worker 0 alive in its check so memory can still stop the two-worker pool.
        await firstCheck;
        resume();
        if (stop === "memory") session.options.onMemorySample?.({ samples: 1, rssLastMb: 19_000 });
        if (stop === "timeout")
          controller.abort(
            new Error("[Parallel] Capture failed: Runtime.callFunctionOn timed out"),
          );
        if (stop === "browser") throw new Error("Target closed");
      }
      return { frameIndex, path, time, captureTimeMs: 1 };
    });
    try {
      const attempts = await capturePool(workDir, framesDir, () =>
        controller.signal.aborted ? new AbortController().signal : controller.signal,
      );
      expect(attempts.map((attempt) => attempt.frameCount)).toEqual([4, 2]);
      expect(captured.sort()).toEqual([0, 1, 2, 2, 3, 3]);
      expect(checked.sort()).toEqual([
        "clean-frame-0",
        "clean-frame-1",
        "clean-frame-2",
        "clean-frame-3",
      ]);
      expect(readFileSync(join(framesDir, "frame_000002.jpg"), "utf8")).toBe("clean-frame-2");
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);

it.each([2, 1])("limits retries for two separated gaps to a pool of %i", async (fit) => {
  const workDir = mkdtempSync(join(tmpdir(), "hf-gap-retry-"));
  const framesDir = join(workDir, "frames");
  const retries = new Map<string, number[]>();
  let batch = 0;
  let finished = 0;
  let release!: () => void;
  const verified = new Promise<void>((resolve) => (release = resolve));
  vi.mocked(comparePictures).mockResolvedValue({ db: Infinity, worstAreaDb: Infinity });
  vi.mocked(initializeSession).mockImplementation(async (session) => {
    if (batch > 1)
      Object.assign(session, {
        chromeMemory: { sampleOnce: async () => {}, stats: () => ({ rssLastMb: 12_000 / fit }) },
      });
  });
  vi.mocked(closeCaptureSession).mockImplementation(async () => {
    if (batch === 1 && ++finished === 6) release();
  });
  vi.mocked(captureFrame).mockImplementation(async (session, frameIndex, time) => {
    if (batch === 1 && (frameIndex === 25 || frameIndex === 65)) {
      await verified;
      throw new Error("Runtime.callFunctionOn timed out");
    }
    if (batch > 1) {
      const frames = retries.get(session.outputDir) ?? [];
      frames.push(frameIndex);
      retries.set(session.outputDir, frames);
    }
    const path = join(session.outputDir, `frame_${String(frameIndex).padStart(6, "0")}.jpg`);
    session.deVerifyFrames?.set(frameIndex, Buffer.from("truth"));
    writeFileSync(path, `batch-${batch}-frame-${frameIndex}`);
    return { frameIndex, path, time, captureTimeMs: 1 };
  });
  try {
    const attempts = await capturePool(
      workDir,
      framesDir,
      () => {
        batch++;
        return new AbortController().signal;
      },
      80,
      8,
    );
    expect(attempts.map((a) => a.frameCount)).toEqual([80, 20]);
    expect(attempts.map((a) => a.workers)).toEqual([8, fit]);
    expect([...retries.values()]).toEqual(
      [20, 60].map((start) => Array.from({ length: 10 }, (_, i) => start + i)),
    );
  } finally {
    vi.mocked(initializeSession).mockReset();
    vi.mocked(closeCaptureSession).mockResolvedValue(undefined);
    rmSync(workDir, { recursive: true, force: true });
  }
});
