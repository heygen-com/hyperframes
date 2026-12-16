// A page whose timeline callback never returns fails once, as the composition's script, on every capture path.
// Needs Chrome + ffmpeg: integration lane.

import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { classifyCaptureFailure, isPageBusyOnly, resolveConfig } from "@hyperframes/engine";
import { createRenderJob, executeRenderJob, isPageScriptBusyError } from "./renderOrchestrator.js";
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
// Below the stall window, so only the page watchdog can end the render this early.
const STALL_MS = "20000";
const WATCHDOG_MS = "5000";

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
  ): Promise<{ error: unknown; ms: number }> {
    warnings.length = 0;
    const saved = [process.env.HF_DE_STALL_MS, process.env.PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS];
    process.env.HF_DE_STALL_MS = limits.stall;
    process.env.PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS = limits.watchdog;
    const started = Date.now();
    try {
      const job = createRenderJob({
        fps: 30,
        quality: "draft",
        workers,
        producerConfig: resolveConfig({ browserGpuMode: "software" }),
        logger: {
          info() {},
          warn: (message: string) => void warnings.push(message),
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
      return { error, ms: Date.now() - started };
    } finally {
      const [stall, watchdog] = saved;
      if (stall === undefined) delete process.env.HF_DE_STALL_MS;
      else process.env.HF_DE_STALL_MS = stall;
      if (watchdog === undefined) delete process.env.PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS;
      else process.env.PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS = watchdog;
    }
  }

  for (const workers of [1, 2, undefined] as const) {
    it(`fails once as the page's script with ${workers ?? "auto"} capture worker(s)`, async () => {
      const { error, ms } = await renderWith(workers);
      expect(isPageScriptBusyError(error)).toBe(true);
      expect(isPageBusyOnly(error)).toBe(true);
      expect(classifyCaptureFailure(error).kind).toBe("authoring");
      expect(ms).toBeLessThan(Number(STALL_MS));
      expect(
        warnings.filter((message) =>
          /re-rendering|retrying|calibration failed|trying once more/.test(message),
        ),
      ).toEqual([]);
    }, 120_000);
  }

  // A stall window under the watchdog, as BeginFrame's first-frame deadline sets: the stall check names the page.
  it("fails once as the page's script when the stall check trips before the watchdog", async () => {
    const { error, ms } = await renderWith(2, { stall: "5000", watchdog: "30000" });
    expect(isPageScriptBusyError(error)).toBe(true);
    expect(classifyCaptureFailure(error).kind).toBe("authoring");
    expect(warnings.filter((message) => /re-rendering|retrying|timed out/.test(message))).toEqual(
      [],
    );
    expect(ms).toBeLessThan(30_000);
  }, 120_000);
});
