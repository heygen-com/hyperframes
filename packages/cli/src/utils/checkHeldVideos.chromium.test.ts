import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { inspectHdrAutoPromotion } from "./hdrPromotion.js";
import { findFFmpeg } from "../browser/ffmpeg.js";
import { findSystemBrowser } from "../browser/manager.js";
import { openSettledCompositionPage } from "../capture/captureCompositionFrame.js";
import { captureFindingFrames, createPageDriver } from "./checkBrowser.js";
import * as frameBank from "../commands/snapshotFrameBank.js";
import { framePixels } from "./framePixels.js";
import { holdCheckVideos, type HeldVideos } from "./checkHeldVideos.js";
import { checkExitCode, DEFAULT_CHECK_OPTIONS, runCheckPipeline } from "./checkPipeline.js";
import { serveStaticProjectHtml } from "./staticProjectServer.js";

const ffmpeg = findFFmpeg();
const chrome = [process.env.HYPERFRAMES_BROWSER_PATH, process.env.PUPPETEER_EXECUTABLE_PATH].find(
  (path) => path && existsSync(path),
);
const runs =
  !!ffmpeg &&
  !!(chrome ?? findSystemBrowser()) &&
  (process.platform !== "win32" || process.env.HYPERFRAMES_BROWSER_TESTS === "1");

// MPEG-4 Part 2: a codec no Chrome decodes and every FFmpeg encodes. The clip is white, the page behind it black.
const film = (video: string) => `<!doctype html><html><body style="margin:0;background:#000">
<div id="root" data-composition-id="main" data-start="0" data-duration="4" data-width="640" data-height="360"
  style="position:relative;width:640px;height:360px;background:#000">
  <video ${video} src="clip.mp4" data-start="0" data-duration="4" muted style="position:absolute;inset:0;width:640px;height:360px"></video>
  <h1 id="title" data-start="0" data-duration="4" style="position:absolute;left:80px;top:140px;margin:0;color:#ddd;font:600 48px sans-serif">Readable</h1>
</div>
<script>
  window.__timelines = { main: { pause() {}, time: () => 0, duration: () => 4, seek() {} } };
</script></body></html>`;

/** Runs `use` on the film in `dir`, opened as check opens it, with its unplayable clip held. */
async function onHeldPage(dir: string, use: (held: HeldVideos, page: Page) => Promise<void>) {
  const html = readFileSync(join(dir, "index.html"), "utf8");
  const held = (await holdCheckVideos(dir, html, async () => 4))!;
  const server = await serveStaticProjectHtml(dir, html, undefined, [], false);
  const { browser, page } = await openSettledCompositionPage(html, server.url, {
    renderReadyTimeoutMs: 1_000,
    renderReadyWarningSuffix: "",
    beforeNavigate: held.beforeNavigate,
    onLoaded: held.onLoaded,
  });
  try {
    await use(held, page);
  } finally {
    await browser.close();
    await server.close();
  }
}

describe.runIf(runs)("videos drawn for check", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "hf-check-held-"));
    writeFileSync(join(dir, "index.html"), film('id="clip"'));
    const made = spawnSync(
      ffmpeg!,
      ["-v", "error", "-f", "lavfi", "-i", "color=white:s=640x360:r=30:d=4"].concat([
        ...["-c:v", "mpeg4", "-pix_fmt", "yuv420p", join(dir, "clip.mp4")],
      ]),
    );
    expect(made.status, String(made.stderr)).toBe(0);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  // fails without the fix: check made a browser copy of the whole clip first, and gave up on it after 2 minutes.
  it("is seen by the contrast pass with no browser copy made", async () => {
    const project = { dir, name: "held", indexPath: join(dir, "index.html") };
    const report = await runCheckPipeline(project, { ...DEFAULT_CHECK_OPTIONS, samples: 2 });
    const contrast = report.contrast.findings.map(({ code, selector }) => `${code} ${selector}`);
    expect(contrast).toContain("contrast_aa_failure #title");
    expect(existsSync(join(dir, ".transcode-cache"))).toBe(false);
  }, 120_000);

  it("is on the page only while a picture is taken", async () => {
    await onHeldPage(dir, async (held, page) => {
      const markup = () => page.evaluate(() => document.getElementById("root")!.innerHTML);
      const before = await markup();
      const shot = await held.shoot(page, 1, () => page.screenshot({ encoding: "base64" }));
      expect([...framePixels(shot).data.subarray(0, 3)].every((value) => value > 230)).toBe(true);
      expect(await markup()).toBe(before);
      // fails without the fix: the rule that hides all but the scope hid the drawn frame with its <video>.
      const driver = createPageDriver(page, undefined, undefined, dir, true, held);
      await driver.seek(1, true);
      const scoped = framePixels(await driver.captureFrame("#clip")).data;
      expect([...scoped.subarray(0, 4)].every((value) => value > 230)).toBe(true);
      expect(held.unread()).toEqual([]);
    });
  }, 120_000);

  it("draws the active MPEG-4 overlay that render paints over a hidden video", async () => {
    const own = mkdtempSync(join(dir, "overlay-"));
    copyFileSync(join(dir, "clip.mp4"), join(own, "clip.mp4"));
    const blue = spawnSync(ffmpeg!, [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=blue:s=640x360:r=30:d=4",
      "-c:v",
      "mpeg4",
      join(own, "blue.mp4"),
    ]);
    expect(blue.status, String(blue.stderr)).toBe(0);
    const html = film('id="white"').replace(
      "</video>",
      "</video><style>.gone{visibility:hidden!important}</style>" +
        '<video id="blue" class="gone" src="blue.mp4" muted data-start="0" data-duration="4" style="position:absolute;inset:0;width:640px;height:360px"></video>',
    );
    const indexPath = join(own, "index.html");
    writeFileSync(indexPath, html);
    const report = await runCheckPipeline(
      { dir: own, name: "overlay", indexPath },
      { ...DEFAULT_CHECK_OPTIONS, snapshots: true, at: [1] },
    );
    expect(report.snapshots.files).toHaveLength(1);
    const { data } = framePixels(readFileSync(join(own, report.snapshots.files[0]!), "base64"));
    expect([...data.slice(0, 3)].map((value) => value > 128)).toEqual([false, false, true]);
  }, 120_000);

  it("draws several oversized playable videos at successive sample times", async () => {
    const own = mkdtempSync(join(dir, "large-"));
    for (const [name, first, second] of [
      ["left", "white", "red"],
      ["right", "blue", "lime"],
    ] as const) {
      const made = spawnSync(ffmpeg!, [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        `color=${first}:s=1600x900:r=10:d=4`,
        "-vf",
        `drawbox=color=${second}:t=fill:enable='gte(t,2)'`,
        "-c:v",
        "libx264",
        "-threads",
        "2",
        "-preset",
        "ultrafast",
        "-g",
        "60",
        join(own, name + ".mp4"),
      ]);
      expect(made.status, String(made.stderr)).toBe(0);
    }
    const clip = (id: string, src: string, left: number, duration = 4) =>
      `<video id="${id}" src="${src}.mp4" data-start="0" data-duration="${duration}" muted style="position:absolute;left:${left}px;top:0;width:320px;height:360px;"></video>`;
    const html = film('id="clip"').replace(
      /<video .*?<\/video>/,
      clip("left", "left", 0) +
        clip("right", "right", 320) +
        "<style>#hidden{visibility:hidden!important}</style>" +
        clip("hidden", "right", 160, 2),
    );
    const indexPath = join(own, "index.html");
    writeFileSync(indexPath, html);
    const bank = vi.spyOn(frameBank, "createFrameBank");
    try {
      const report = await runCheckPipeline(
        { dir: own, name: "large", indexPath },
        { ...DEFAULT_CHECK_OPTIONS, snapshots: true, at: [1, 3] },
      );
      expect(report.snapshots.times).toEqual([1, 3]);
      expect(report.snapshots.files).toHaveLength(2);
      for (const [i, file] of report.snapshots.files.entries()) {
        const { data, width } = framePixels(readFileSync(join(own, file), "base64"));
        const pixel = (x: number) => {
          const offset = (120 * width + x) * 4;
          return [...data.slice(offset, offset + 3)].map((value) => value > 128);
        };
        expect(pixel(30)).toEqual(i === 0 ? [true, true, true] : [true, false, false]);
        expect(pixel(200)).toEqual(i === 0 ? pixel(600) : pixel(30));
        expect(pixel(600)).toEqual(i === 0 ? [false, false, true] : [false, true, false]);
      }
      expect(bank.mock.results[0]?.value.stats).toMatchObject({ passes: 2, sharedFrames: 4 });
    } finally {
      bank.mockRestore();
    }
  }, 120_000);

  const checked = async (name: string, html: string, clips: Record<string, string>) => {
    const own = mkdtempSync(join(dir, `${name}-`));
    for (const [to, from] of Object.entries(clips)) copyFileSync(from, join(own, to));
    writeFileSync(join(own, "index.html"), html);
    const project = { dir: own, name, indexPath: join(own, "index.html") };
    return runCheckPipeline(project, { ...DEFAULT_CHECK_OPTIONS, samples: 2 });
  };

  it("starts the shared video wait before the page runs its first script", async () => {
    const html = film('id="clip"').replace(
      "<script>",
      '<script>console.warn("video wait spent: " + window.__hfCheckVideoWait?.timedOut);',
    );
    const report = await checked("video-wait", html, { "clip.mp4": join(dir, "clip.mp4") });
    expect(report.runtime.findings.map((finding) => finding.message)).toContainEqual(
      expect.stringContaining("video wait spent: false"),
    );
  }, 120_000);

  // fails without the fix: with the film's other video drawn, the page had no way to ask for this one's copy.
  it("leaves a video only a script names to its browser copy", async () => {
    const clip = join(dir, "clip.mp4");
    const second = `<video id="late" data-start="0" data-duration="4" muted style="position:absolute;left:0;top:0;width:640px;height:360px"></video>`;
    const html = film('id="clip"')
      .replace('width:640px;height:360px"></video>', 'width:10px;height:10px"></video>' + second)
      .replace("<script>", '<script>document.getElementById("late").src = "late.mp4";');
    const report = await checked("late", html, { "clip.mp4": clip, "late.mp4": clip });
    const contrast = report.contrast.findings.map(({ code, selector }) => `${code} ${selector}`);
    expect(contrast).toContain("contrast_aa_failure #title");
  }, 120_000);

  it.skipIf(process.platform === "win32")(
    "does not blame a complete clip when ffprobe reaches its deadline",
    async () => {
      const probe = join(dir, "slow-probe");
      writeFileSync(
        probe,
        '#!/bin/sh\n[ "$1" = "-v" ] || exit 1\nmkfifo "$0.started" && exec cat "$0.started"\n',
        { mode: 0o700 },
      );
      const video = "slow-copy.mp4";
      copyFileSync(join(dir, "clip.mp4"), join(dir, video));
      vi.stubEnv("HYPERFRAMES_FFPROBE_PATH", probe);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const inspection = { unreadable: [] as string[], unchecked: [] as string[] };
        const pending = inspectHdrAutoPromotion(
          { dir, name: "valid", indexPath: join(dir, "index.html") },
          { videos: [{ src: video, hasAudio: false }], images: [] },
          undefined,
          inspection,
        );
        await vi.waitFor(() => expect(existsSync(probe + ".started")).toBe(true));
        await vi.advanceTimersByTimeAsync(30_000);
        await pending;
        expect(inspection).toEqual({ unreadable: [], unchecked: [video] });
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not blame the clip when ffprobe cannot start",
    async () => {
      const nonExecutable = join(dir, "unavailable");
      writeFileSync(nonExecutable, "", { mode: 0o600 });
      vi.stubEnv("HYPERFRAMES_FFPROBE_PATH", nonExecutable);
      try {
        const video = "valid-copy.mp4";
        copyFileSync(join(dir, "clip.mp4"), join(dir, video));
        const inspection = { unreadable: [] as string[], unchecked: [] as string[] };
        await inspectHdrAutoPromotion(
          { dir, name: "valid", indexPath: join(dir, "index.html") },
          { videos: [{ src: video, hasAudio: false }], images: [] },
          undefined,
          inspection,
        );
        expect(inspection).toEqual({ unreadable: [], unchecked: [video] });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["muted", "ulimit -c 0; kill -ABRT $$"],
    ["abort", "ulimit -c 0; kill -ABRT $$"],
    ["missing", "echo 'dyld: Library not loaded' >&2; exit 127"],
    ["loader", "echo 'error while loading shared libraries' >&2; exit 1"],
  ])(
    "keeps a complete clip inconclusive on ffprobe launch failure (%s)",
    async (name, command) => {
      const probe = join(dir, name);
      writeFileSync(probe, `#!/bin/sh\n${command}\n`, { mode: 0o700 });
      vi.stubEnv("HYPERFRAMES_FFPROBE_PATH", probe);
      try {
        const base = film('id="clip"').replace(/<h1.*<\/h1>/, "");
        const html =
          name === "muted"
            ? base
            : base
                .replace(" muted", ' data-has-audio="true"')
                .replace("clip.mp4", "clip.mp4?take=2#cut");
        const report = await checked(name, html, { "clip.mp4": join(dir, "clip.mp4") });
        expect(report.runtime.findings).not.toContainEqual(
          expect.objectContaining({ code: "video_source_unreadable" }),
        );
        expect(report.runtime.findings).toContainEqual(
          expect.objectContaining({
            code: "video_source_unchecked",
            severity: "info",
            message: expect.stringContaining("clip.mp4"),
          }),
        );
        if (name !== "muted") {
          expect(report.audio.findings).toContainEqual(
            expect.objectContaining({
              code: "audio_source_unchecked",
              severity: "info",
              message: "Could not check the audio in clip.mp4 with ffprobe.",
            }),
          );
        }
        expect(checkExitCode(report)).toBe(0);
      } finally {
        vi.unstubAllEnvs();
      }
    },
    120_000,
  );

  it("fails check and names a video missing its MP4 index", async () => {
    const broken = join(dir, "truncated.mp4");
    const whole = readFileSync(join(dir, "clip.mp4"));
    const end = whole.indexOf("moov") - 4;
    expect(end).toBeGreaterThan(whole.indexOf("mdat"));
    writeFileSync(broken, whole.subarray(0, end));
    const report = await checked("truncated", film('id="clip"'), { "clip.mp4": broken });
    const unread = report.runtime.findings.filter(({ code }) => code === "video_source_unreadable");
    expect(unread).toHaveLength(1);
    expect(unread[0]).toMatchObject({
      severity: "error",
      message: expect.stringContaining("clip.mp4"),
    });
    expect(unread[0]!.message).not.toContain(dir);
    expect(checkExitCode(report)).toBe(1);
  }, 120_000);

  // fails without the fix: each look at the file added two warnings, all at 0 s, naming this computer's folders.
  it("is named once when its file cannot be read", async () => {
    const broken = join(dir, "broken.mp4");
    const whole = readFileSync(join(dir, "clip.mp4"));
    const media = whole.indexOf("mdat") + 4;
    writeFileSync(broken, whole.fill(0, media, whole.indexOf("moov") - 4));
    const report = await checked("broken", film('id="clip"'), { "clip.mp4": broken });
    const unread = report.runtime.findings.filter(({ code }) => code === "video_frame_unread");
    expect(unread).toHaveLength(1);
    expect(unread[0]!.message).toContain("A frame of clip.mp4 could not be read");
    expect(unread[0]!.message).not.toContain(dir);
  }, 120_000);

  // fails without the fix: FFmpeg gives no frame and no error for a file cut off after its header, so nothing was said.
  it("is named when its file holds no frame", async () => {
    const own = mkdtempSync(join(dir, "header-"));
    const whole = join(own, "whole.mp4");
    const copied = [
      "-v",
      "error",
      "-i",
      join(dir, "clip.mp4"),
      "-c",
      "copy",
      "-movflags",
      "+faststart",
    ];
    expect(spawnSync(ffmpeg!, [...copied, whole]).status).toBe(0);
    writeFileSync(join(own, "index.html"), film('id="clip"').replace(/<h1.*<\/h1>/, ""));
    const bytes = readFileSync(whole);
    writeFileSync(join(own, "clip.mp4"), bytes.subarray(0, bytes.indexOf("mdat") + 4));
    await onHeldPage(own, async (held, page) => {
      const driver = createPageDriver(page, undefined, undefined, own, true, held);
      await driver.initialize(false);
      await driver.seek(1, true);
      await page.evaluate(() =>
        Reflect.set(window, "__hyperframesEmptyStageColor", () => [0, 0, 0, 255]),
      );
      expect(await driver.stageLook?.(() => driver.captureFrame())).toBe("unavailable");
      expect(held.unread().map(({ time }) => time)).toEqual([1]);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await captureFindingFrames(
        { dir: own, name: "missing", indexPath: join(own, "index.html") },
        DEFAULT_CHECK_OPTIONS,
        [{ time: 1, filename: "missing.png" }],
      );
      expect(result.written).toEqual([]);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("A frame of clip.mp4 could not be read"),
      );
    } finally {
      warn.mockRestore();
    }
  }, 120_000);

  it("keeps its browser copy when nothing names it for the drawing", async () => {
    expect(await holdCheckVideos(dir, film(""), async () => 4)).toBeUndefined();
  });
});
