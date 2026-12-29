// A renderer that dies mid-capture is retried; a spinning script is still a busy page.
// Needs Chrome + ffmpeg: integration lane.

import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  classifyCaptureFailure,
  isPageBusyOnly,
  isPageCrashedError,
  resolveConfig,
} from "@hyperframes/engine";
import { createRenderJob, executeRenderJob, isPageScriptBusyError } from "./renderOrchestrator.js";
import { NO_FFMPEG } from "../__test_utils__/ffmpeg.js";

const GSAP_PATH = resolve(import.meta.dirname, "../../../core/node_modules/gsap/dist/gsap.min.js");

function film(seekBody: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <script src="assets/gsap.min.js"></script>
  <style>* { margin: 0; } body { background: #222; } #box { position: absolute; width: 40px; height: 40px; background: #e33; }</style>
</head>
<body>
  <div id="root" data-composition-id="main" data-start="0" data-duration="8"
    data-width="160" data-height="90" data-fps="30">
    <div id="box" class="clip" data-start="0" data-duration="8"></div>
  </div>
  <script>
    const tl = gsap.timeline({ paused: true }).to("#box", { x: 120, duration: 8 }, 0);
    ${seekBody}
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = tl;
  </script>
</body>
</html>
`;
}

const FILM = film("");
const BUSY = film("tl.call(() => { for (;;) {} }, [], 2);");

function descendantPids(root: number): number[] {
  const children = new Map<number, number[]>();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const list = children.get(ppid) ?? [];
      list.push(Number(entry));
      children.set(ppid, list);
    } catch {
      /* process ended while listing */
    }
  }
  const found: number[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const pid = stack.pop();
    if (pid === undefined) break;
    for (const child of children.get(pid) ?? []) {
      found.push(child);
      stack.push(child);
    }
  }
  return found;
}

function killRendererChild(): boolean {
  let killed = false;
  for (const pid of descendantPids(process.pid)) {
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (cmd.includes("--type=renderer")) {
        process.kill(pid, "SIGKILL");
        killed = true;
      }
    } catch {
      /* process ended while listing */
    }
  }
  return killed;
}

describe.skipIf(NO_FFMPEG)("a render whose page process ends mid-capture", () => {
  const root = mkdtempSync(join(tmpdir(), "hf-page-crash-"));
  mkdirSync(join(root, "assets"));
  copyFileSync(GSAP_PATH, join(root, "assets", "gsap.min.js"));
  writeFileSync(join(root, "index.html"), FILM);
  writeFileSync(join(root, "busy.html"), BUSY);
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  async function render(options: {
    output: string;
    segmented?: boolean;
    format?: "mp4" | "png-sequence";
    entryFile?: string;
    killRenderer?: boolean;
    watchdogMs?: string;
  }): Promise<{ error: unknown; retries: string[] }> {
    const retries: string[] = [];
    let killed = false;
    const savedWatchdog = process.env.PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS;
    const savedSegmented = process.env.HF_SEGMENTED_CAPTURE;
    if (options.watchdogMs) process.env.PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS = options.watchdogMs;
    else delete process.env.PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS;
    if (options.segmented) process.env.HF_SEGMENTED_CAPTURE = "true";
    else delete process.env.HF_SEGMENTED_CAPTURE;
    const job = createRenderJob({
      fps: 30,
      quality: "draft",
      workers: 1,
      format: options.format ?? "mp4",
      entryFile: options.entryFile,
      producerConfig: resolveConfig({
        browserGpuMode: "software",
        captureOverrides: { segmentedCapture: Boolean(options.segmented) },
      }),
      logger: {
        info() {},
        warn: (message: string) => void retries.push(message),
        error() {},
        debug() {},
      },
    });
    try {
      const error = await executeRenderJob(job, root, join(root, options.output), (progressJob) => {
        if (!options.killRenderer || killed) return;
        if ((progressJob.framesRendered ?? 0) < 5) return;
        killed = killRendererChild();
      }).then(
        () => null,
        (err: unknown) => err,
      );
      if (options.killRenderer) expect(killed).toBe(true);
      return { error, retries };
    } finally {
      if (savedWatchdog === undefined) delete process.env.PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS;
      else process.env.PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS = savedWatchdog;
      if (savedSegmented === undefined) delete process.env.HF_SEGMENTED_CAPTURE;
      else process.env.HF_SEGMENTED_CAPTURE = savedSegmented;
    }
  }

  it("retries a segmented capture once after SIGKILL of the renderer, with the default watchdog", async () => {
    const { error, retries } = await render({
      output: "segmented.mp4",
      segmented: true,
      killRenderer: true,
    });
    expect(error, String(error)).toBeNull();
    expect(retries.some((message) => /browser target lost; retrying once/.test(message))).toBe(
      true,
    );
  }, 120_000);

  it("does not call a crashed disk or streaming page busy", async () => {
    const streaming = await render({
      output: "stream.mp4",
      killRenderer: true,
    });
    expect(isPageScriptBusyError(streaming.error)).toBe(false);
    expect(isPageBusyOnly(streaming.error)).toBe(false);
    if (streaming.error) {
      expect(
        isPageCrashedError(streaming.error) || classifyCaptureFailure(streaming.error).kind,
      ).toBeTruthy();
    }

    const disk = await render({
      output: "frames",
      format: "png-sequence",
      killRenderer: true,
    });
    expect(isPageScriptBusyError(disk.error)).toBe(false);
    expect(isPageBusyOnly(disk.error)).toBe(false);
  }, 120_000);

  it("still fails a real infinite loop as CAPTURE_PAGE_BUSY", async () => {
    const { error } = await render({
      output: "busy.mp4",
      entryFile: "busy.html",
      watchdogMs: "5000",
    });
    expect(isPageScriptBusyError(error), String(error)).toBe(true);
    expect(isPageBusyOnly(error)).toBe(true);
  }, 120_000);
});
