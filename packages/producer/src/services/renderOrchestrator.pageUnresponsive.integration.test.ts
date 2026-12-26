// A page whose timeline callback never returns fails as the composition's script on every capture path.
// With several browsers it gets one more try, with a single browser.
// Needs Chrome + ffmpeg: integration lane.

import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { classifyCaptureFailure, isPageBusyOnly, resolveConfig } from "@hyperframes/engine";
import {
  createRenderJob,
  executeRenderJob,
  isPageScriptBusyError,
  RenderQualityError,
} from "./renderOrchestrator.js";
import { resolveCaptureStallTimeoutMs } from "./render/stages/captureStreamingStage.js";
import { NO_FFMPEG } from "../__test_utils__/ffmpeg.js";

const GSAP_PATH = resolve(import.meta.dirname, "../../../core/node_modules/gsap/dist/gsap.min.js");
const INDEX = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <script src="assets/gsap.min.js"></script>
  <style>* { margin: 0; } body { background: #222; } #box { position: absolute; width: 40px; height: 40px; background: #e33; }</style>
</head>
<body>
  <div id="root" data-composition-id="main" data-start="0" data-duration="4"
    data-width="160" data-height="90" data-fps="30">
    <div id="box"></div>
  </div>
  <script>
    window.__timelines["main"] = gsap.timeline({ paused: true })
      .to("#box", { x: 120, duration: 4 }, 0)
      .call(() => { for (;;) {} }, [], 2);
  </script>
</body>
</html>
`;
// Below the stall window, so the page watchdog is the check that names the page.
const STALL_MS = "30000";
const WATCHDOG_MS = "5000";
// Closing the page fails the render within a few seconds; without the close only the stall window, far later, could.
const AFTER_CLOSE_MS = 10_000;

/** The setting of the check that called the page busy, read from the busy error in the failure's cause chain. */
function decidingSetting(error: unknown): string | undefined {
  for (let at = error, depth = 0; at instanceof Error && depth < 8; at = at.cause, depth++) {
    if (/^\[Render\] The composition's script kept the page busy/.test(at.message)) {
      return /(\w+) sets how long the page may stay busy/.exec(at.message)?.[1];
    }
  }
  return undefined;
}

describe("the page watchdog's default", () => {
  it("fires before the capture stall window ends", () => {
    const names = [
      "HF_DE_STALL_MS",
      "HF_DE_PARALLEL_STALL_MS",
      "PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS",
    ];
    const saved = names.map((name) => process.env[name]);
    for (const name of names) delete process.env[name];
    try {
      // A ping is checked every 5 s, so the watchdog can fire up to 5 s past its limit.
      expect(resolveConfig().pageUnresponsiveTimeoutMs! + 5_000).toBeLessThan(
        resolveCaptureStallTimeoutMs(),
      );
    } finally {
      names.forEach((name, at) => {
        if (saved[at] !== undefined) process.env[name] = saved[at];
      });
    }
  });
});

describe.skipIf(NO_FFMPEG)("a render whose timeline callback never returns", () => {
  const root = mkdtempSync(join(tmpdir(), "hf-page-unresponsive-"));
  mkdirSync(join(root, "assets"));
  copyFileSync(GSAP_PATH, join(root, "assets", "gsap.min.js"));
  writeFileSync(join(root, "index.html"), INDEX);
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const warnings: string[] = [];
  async function renderWith(
    workers: number | undefined,
    limits = { stall: STALL_MS, watchdog: WATCHDOG_MS },
    entryFile?: string,
  ): Promise<{ error: unknown; failedAfterPageClosedMs?: number }> {
    warnings.length = 0;
    // The watchdog warns as it closes the page: time the failure from there, not from browser start-up.
    let pageClosedAt: number | undefined;
    const warn = console.warn;
    const spy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      if (String(args[0]).startsWith("[FrameCapture] page unresponsive")) pageClosedAt = Date.now();
      warn(...args);
    });
    const saved = [process.env.HF_DE_STALL_MS, process.env.PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS];
    process.env.HF_DE_STALL_MS = limits.stall;
    process.env.PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS = limits.watchdog;
    try {
      const job = createRenderJob({
        fps: 30,
        quality: "draft",
        workers,
        entryFile,
        producerConfig: resolveConfig({ browserGpuMode: "software" }),
        logger: {
          info() {},
          warn: (message: string, data?: object) =>
            void warnings.push(`${message} ${JSON.stringify(data)}`),
          error() {},
          debug() {},
        },
      });
      const error = await executeRenderJob(
        job,
        root,
        join(root, `out-${workers ?? "auto"}.mp4`),
      ).then(
        () => null,
        (err: unknown) => err,
      );
      return {
        error,
        failedAfterPageClosedMs: pageClosedAt === undefined ? undefined : Date.now() - pageClosedAt,
      };
    } finally {
      spy.mockRestore();
      const [stall, watchdog] = saved;
      if (stall === undefined) delete process.env.HF_DE_STALL_MS;
      else process.env.HF_DE_STALL_MS = stall;
      if (watchdog === undefined) delete process.env.PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS;
      else process.env.PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS = watchdog;
    }
  }

  const retries = () =>
    warnings.filter((message) =>
      /re-rendering|; retrying|resuming|calibration failed|trying once more/.test(message),
    );
  const oneBrowserRetry = (setting: string) => [
    expect.stringMatching(
      new RegExp(`page busy beside other browsers; retrying .*${setting} sets how long`),
    ),
  ];

  for (const workers of [1, 2, undefined] as const) {
    it(`fails as the page's script with ${workers ?? "auto"} capture worker(s)`, async () => {
      const { error, failedAfterPageClosedMs } = await renderWith(workers);
      expect(isPageScriptBusyError(error)).toBe(true);
      expect(isPageBusyOnly(error)).toBe(true);
      expect(classifyCaptureFailure(error).kind).toBe("authoring");
      expect(decidingSetting(error)).toBe("PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS");
      expect(failedAfterPageClosedMs, "the watchdog never closed the page").toBeDefined();
      expect(failedAfterPageClosedMs).toBeLessThan(AFTER_CLOSE_MS);
      if (workers !== undefined)
        expect(retries()).toEqual(
          workers > 1 ? oneBrowserRetry("PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS") : [],
        );
      else expect(retries().length).toBeLessThanOrEqual(1);
    }, 120_000);
  }

  // fails without the fix: calibration met the busy page first, and the render never said its audio had failed too.
  it("fails on its audio when that could not be read either", async () => {
    writeFileSync(join(root, "assets", "bad.mp3"), "not an mp3");
    writeFileSync(
      join(root, "bad-audio.html"),
      INDEX.replace(
        '<div id="box"></div>',
        '<div id="box"></div><audio id="a" src="assets/bad.mp3" data-start="0" data-duration="4" data-track-index="1"></audio>',
      ),
    );
    const { error } = await renderWith(undefined, undefined, "bad-audio.html");
    expect(error).toBeInstanceOf(RenderQualityError);
    expect(isPageBusyOnly(error)).toBe(false);
  }, 120_000);

  // A stall window under the watchdog, as BeginFrame's first-frame deadline sets: the stall check names the page.
  it("fails as the page's script when the stall check trips before the watchdog", async () => {
    const { error } = await renderWith(2, { stall: "5000", watchdog: "30000" });
    expect(isPageScriptBusyError(error), String(error)).toBe(true);
    expect(classifyCaptureFailure(error).kind).toBe("authoring");
    expect(retries()).toEqual(oneBrowserRetry("HF_DE_STALL_MS"));
  }, 120_000);
});
