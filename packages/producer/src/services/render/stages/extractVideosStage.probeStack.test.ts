import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const { extractMediaMetadataMock } = vi.hoisted(() => ({ extractMediaMetadataMock: vi.fn() }));

vi.mock("@hyperframes/engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hyperframes/engine")>();
  return { ...actual, extractMediaMetadata: extractMediaMetadataMock };
});

import { createConsoleLogger } from "../../../logger.js";
import { createRenderFileLogger } from "../../renderOrchestrator.js";
import { probeColorSpaceSafely, runExtractVideosStage } from "./extractVideosStage.js";

function spawnProbeThatThrows(): never {
  throw new TypeError('"error" is not a function');
}

describe("a failed HDR probe in the debug log", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the warning line and adds the stack of the error and its cause", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-probe-stack-"));
    tempDirs.push(dir);
    const logPath = join(dir, "render.log");
    let thrown: unknown;
    try {
      spawnProbeThatThrows();
    } catch (error) {
      thrown = error;
    }
    extractMediaMetadataMock.mockRejectedValueOnce(
      new Error("probe wrapper failed", { cause: thrown }),
    );

    const colorSpace = await probeColorSpaceSafely(
      join(dir, "still.png"),
      createRenderFileLogger(logPath, createConsoleLogger("error")),
    );

    expect(colorSpace).toBeNull();
    const log = readFileSync(logPath, "utf8");
    expect(log).toContain(
      'WRN HDR color-space probe failed; treating source as SDR {"path":"' +
        join(dir, "still.png").replaceAll("\\", "\\\\") +
        '","error":"probe wrapper failed"}',
    );
    expect(log).toMatch(
      /DBG HDR color-space probe failed .*\[cause\]: TypeError: \\"error\\" is not a function/,
    );
    expect(log).toMatch(/DBG .*at spawnProbeThatThrows/);
  });

  it("probes local HDR PNG, JPEG, and SVG images from headers without calling ffprobe", async () => {
    extractMediaMetadataMock.mockClear();
    const dir = mkdtempSync(join(tmpdir(), "hf-probe-fast-"));
    tempDirs.push(dir);
    const jpgPath = join(dir, "photo.jpg");
    const svgPath = join(dir, "icon.svg");
    const hdrPngPath = resolve(__dirname, "../../../../tests/hdr-regression/src/hdr-photo-pq.png");
    writeFileSync(jpgPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]));
    writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');

    expect(await probeColorSpaceSafely(jpgPath, undefined)).toBeNull();
    expect(await probeColorSpaceSafely(svgPath, undefined)).toBeNull();
    expect(await probeColorSpaceSafely(hdrPngPath, undefined)).toEqual({
      colorPrimaries: "bt2020",
      colorTransfer: "smpte2084",
      colorSpace: "gbr",
    });
    expect(extractMediaMetadataMock).not.toHaveBeenCalled();
  });

  // fails without the fix: HDR image fallback omits the render signal, so abort waits on all 12 probes.
  it("cancels the 12-image HDR fallback batch immediately when the render aborts", async () => {
    extractMediaMetadataMock.mockReset();
    const dir = mkdtempSync(join(tmpdir(), "hf-hdr-12-abort-"));
    tempDirs.push(dir);
    const images = Array.from({ length: 12 }, (_, i) => {
      const name = `img-${i}.tiff`;
      writeFileSync(join(dir, name), Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]));
      return { id: `img-${i}`, src: name, start: 0, end: 5 };
    });

    const receivedSignals: Array<AbortSignal | undefined> = [];
    const releaseProbes: Array<() => void> = [];
    let notifyAllStarted!: () => void;
    const allStarted = new Promise<void>((resolve) => {
      notifyAllStarted = resolve;
    });

    extractMediaMetadataMock.mockImplementation(
      (_path: string, options?: { signal?: AbortSignal }) => {
        const sig = options?.signal;
        receivedSignals.push(sig);
        if (receivedSignals.length === images.length) notifyAllStarted();
        return new Promise((resolve, reject) => {
          if (sig?.aborted) {
            reject(sig.reason ?? new Error("aborted"));
            return;
          }
          const onAbort = () => reject(sig?.reason ?? new Error("aborted"));
          sig?.addEventListener("abort", onAbort, { once: true });
          releaseProbes.push(() => {
            sig?.removeEventListener("abort", onAbort);
            resolve({ colorSpace: null });
          });
        });
      },
    );

    const controller = new AbortController();
    const stagePending = runExtractVideosStage({
      projectDir: dir,
      compiledDir: dir,
      workDir: dir,
      job: { config: { hdrMode: "auto", fps: { num: 30, den: 1 } } } as never,
      composition: { videos: [], audios: [], images, duration: 5 } as never,
      width: 1920,
      height: 1080,
      fps: { num: 30, den: 1 },
      duration: 5,
      totalFrames: 150,
      outputFormat: "mp4",
      outputExtension: ".mp4",
      forceScreenshot: false,
      needsAlpha: false,
      log: createConsoleLogger("error"),
      abortSignal: controller.signal,
      assertNotAborted: () => {
        if (controller.signal.aborted)
          throw controller.signal.reason ?? new Error("render cancelled");
      },
      urlByAbsentLocalPath: new Map(),
      audioDownloadDir: dir,
    } as never);

    await allStarted;
    controller.abort(new Error("render cancelled"));

    const raced = await Promise.race([
      stagePending.then(
        () => "resolved" as const,
        (err) => ({ rejected: String(err) }),
      ),
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 200)),
    ]);
    for (const release of releaseProbes.splice(0)) release();
    await stagePending.catch(() => {});

    expect(raced).toEqual({ rejected: expect.stringMatching(/render cancelled/) });
    expect(receivedSignals).toHaveLength(12);
    expect(receivedSignals.every((s) => s === controller.signal)).toBe(true);
  });
});
