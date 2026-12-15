/**
 * Capture motion blur, in preview and render. Root attributes: data-motion-blur="on"|"off",
 * -shutter (0–720°, default 240), -samples (2–64; unset: at least 32, more for a long smear),
 * -events="on" (callbacks run in the scan, and in pose reads when they move a mover).
 * PAGE_MOTION_BLUR_OFF_GLOBAL (engine blur, or a preview that could not blur) turns all off.
 *
 * Per frame: read movers' poses across the shutter (seeks, no paint), capture the root and crop
 * the movers, hide them and capture the background, then redraw each along its path. A mover
 * whose own pixels change within the shutter is first captured at several shutter times.
 * The root is wrapped, not its children (author selectors keep matching), and only while playing
 * or rendering with something moving: paused, it is plain DOM so Studio can select inside it.
 * Needs html-in-canvas (`drawElementImage`); without it nothing changes.
 */

import { wallClearTimeout, wallSetTimeout } from "../wallClock";
import {
  htmlInCanvasForm,
  markCaptureCanvas,
  markCaptured,
  unmarkCaptured,
  type HtmlInCanvasForm,
} from "../../htmlInCanvas";
import {
  type CaptureDefect,
  type DefectEnv,
  chromeMajor,
  createDefectScan,
  findCaptureDefect,
  scanBackfaceDefect,
} from "../../htmlInCanvasDefects";
import {
  PAGE_DEVICE_SCALE_GLOBAL,
  PAGE_MOTION_BLUR_OFF_GLOBAL,
  installAcceleratedCanvasTracker,
  isAcceleratedCanvas,
  supportsCaptureMotionBlur,
} from "../../pageMotionBlur";
import { swallow } from "../diagnostics";
import { createCompositor, type MoverFrame } from "./composite";
import { readMotionBlurSettings } from "../../motionBlurSettings";
import { scanMovers, whileCallbacksMuted } from "./discover";
import { createFilterTier, FILTER_LIGHTER_LEVELS, setFilterPreviewQuality } from "./filterTier";
import { compositionFingerprint, coverageSampler } from "./fingerprint";
import { readMoverFrames, shutterTimes, stillTimes } from "./frames";
import { type Affine, createPoseReader, translate } from "./pose";
import type { MotionBlurFingerprint } from "../../motionBlurFingerprint";
import {
  type CaptureMotionBlurHost,
  type Config,
  type HandedOffScan,
  type Report,
  type Tier,
  chooseTier,
} from "./tier";

export type { CaptureMotionBlurHost };

type DrawElementContext = CanvasRenderingContext2D & {
  drawElementImage: (el: Element, x: number, y: number) => unknown;
};
type PaintCanvas = HTMLCanvasElement & { requestPaint: () => void };
type CompositeWindow = Window & {
  __hfMotionBlur?: { report: () => Report; probe: () => Report; suspend: () => void };
  __hf_page_composite_pending?: boolean;
  __hf_page_composite_resolve?: () => boolean;
};

/** Marks a mover hidden for the background capture. */
const HIDE_ATTR = "data-hf-motion-blur-hide";
/** On the root while the movers alone are captured; the movers carry MOVER_ATTR. */
const ONLY_ATTR = "data-hf-motion-blur-only";
const MOVER_ATTR = "data-hf-motion-blur-mover";
const SVG_DRAWN_BY_REFERENCE = ["defs", "clipPath", "mask", "pattern", "marker", "symbol"];
const IN_SVG_RESOURCE = SVG_DRAWN_BY_REFERENCE.flatMap((tag) => [tag, `${tag} *`]).join(", ");
const NESTED_CANVAS_KEEPS_ITS_PLACE = `:where([data-hf-motion-blur="capture"] canvas) { translate: 0 0 0; }`;

interface Job {
  seq: number;
  t: number;
  els: HTMLElement[];
  frames: MoverFrame[];
  kept: boolean[];
  /** What the next paint captures: a still, the sharp frame, the movers alone, or the background. */
  phase: "still" | "sharp" | "movers" | "background";
  /** Shutter times the movers that repaint are captured at; `still` indexes the next one. */
  stills: number[];
  still: number;
  /** Seeks the page back to `t` while a still has it elsewhere. */
  back: (() => void) | null;
  /** Engine frames wait for a release: video frames are injected after the seek. */
  armed: boolean;
  /** The paint wait starts on arming, so slow video injection cannot time a frame out unseen. */
  startTimer: () => void;
  ms: number;
  settle: () => void;
}

/** Pose reads per frame; the taps between them are interpolated. A render reads more. */
const PREVIEW_READS = 4;
const RENDER_READS = 8;
/** Same ceiling as vfx: a real paint is two animation frames. */
const PAINT_TIMEOUT_MS = 2000;
/** Consecutive capture failures before the blur turns itself off for the session. */
const MAX_FAILURES = 3;
const LOG_EVERY = 25;

function firstPhase(stills: number[], kept: boolean[]): Job["phase"] {
  if (stills.length) return "still";
  return kept.some(Boolean) ? "movers" : "sharp";
}

function readConfig(root: HTMLElement): Config | null {
  const settings = readMotionBlurSettings((name) => root.getAttribute(name));
  if (!settings.enabled) return null;
  const { shutterDeg, phaseDeg, samples, events, tier } = settings;
  return { shutterDeg, phaseDeg, samples, events, tier };
}

/** Must run before composition scripts: see `installAcceleratedCanvasTracker`. */
export const trackAcceleratedCanvases = installAcceleratedCanvasTracker;

const isAccelerated: DefectEnv["isAccelerated"] = isAcceleratedCanvas;

function unsupported(root: HTMLElement): CaptureDefect | null {
  const off = (window as unknown as Record<string, unknown>)[PAGE_MOTION_BLUR_OFF_GLOBAL];
  if (off) return { code: "renderer-off", reason: `the renderer turned it off (${String(off)})` };
  if (!supportsCaptureMotionBlur()) {
    return {
      code: "unsupported-browser",
      reason: "html-in-canvas (drawElementImage) is unavailable in this browser",
    };
  }
  return findCaptureDefect(root, { isAccelerated, backface: scanBackfaceDefect(root) });
}

function describe(el: Element): string {
  const cls =
    typeof el.className === "string" && el.className
      ? `.${el.className.trim().split(/\s+/).join(".")}`
      : "";
  return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${cls}`;
}

function rootSize(root: HTMLElement): { width: number; height: number } {
  const w = Number(root.getAttribute("data-width")) || root.offsetWidth;
  const h = Number(root.getAttribute("data-height")) || root.offsetHeight;
  return { width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) };
}

function readDpr(): number {
  const injected = Number((window as unknown as Record<string, unknown>)[PAGE_DEVICE_SCALE_GLOBAL]);
  const dpr = injected > 0 ? injected : window.devicePixelRatio;
  return Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
}

function makeCanvas(width: number, height: number, role: string): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * readDpr()));
  canvas.height = Math.max(1, Math.round(height * readDpr()));
  canvas.setAttribute("data-hf-ignore", "");
  canvas.setAttribute("data-hf-motion-blur", role);
  // ponytail: assumes the root sits at its parent's origin (true for compositions); place the
  // canvases at the root's offset if a layout ever puts it elsewhere.
  canvas.style.cssText = `position:absolute;left:0;top:0;width:${width}px;height:${height}px;`;
  return canvas;
}

function createInstance(host: CaptureMotionBlurHost, config: Config, form: HtmlInCanvasForm) {
  const { root } = host;
  const { width, height } = rootSize(root);
  const src = makeCanvas(width, height, "capture") as PaintCanvas;
  const out = makeCanvas(width, height, "output");
  out.style.pointerEvents = "none";
  markCaptureCanvas(src, form);

  const captureContext = src.getContext("2d") as DrawElementContext | null;
  const outputContext = out.getContext("2d");
  if (!captureContext || !outputContext) throw new Error("capture motion blur: no 2D context");
  const sctx: DrawElementContext = captureContext;
  const octx: CanvasRenderingContext2D = outputContext;
  let dpr = readDpr();
  let compositor = createCompositor(width, height, dpr);
  // Hides movers for the background capture without touching author or GSAP opacity.
  const hideRule = document.createElement("style");
  hideRule.setAttribute("data-hf-ignore", "");
  hideRule.textContent = [
    `[${HIDE_ATTR}] { opacity: 0 !important; }`,
    // The root stays visible: a rotated or scaled mover under a hidden root is captured at the origin, untransformed.
    `[${ONLY_ATTR}] { background: none !important; border-color: transparent !important; box-shadow: none !important; outline-color: transparent !important; }`,
    `[${ONLY_ATTR}]::before, [${ONLY_ATTR}]::after, [${ONLY_ATTR}] *:not([${MOVER_ATTR}], [${MOVER_ATTR}] *, ${IN_SVG_RESOURCE}) { visibility: hidden !important; }`,
    `[${ONLY_ATTR}] [${MOVER_ATTR}] { visibility: visible !important; }`,
    `[${ONLY_ATTR}] :is(${SVG_DRAWN_BY_REFERENCE.join(", ")}) { visibility: visible !important; }`,
    NESTED_CANVAS_KEEPS_ITS_PLACE,
  ].join("\n");

  let movers: HTMLElement[] = [];
  let pads = new Map<HTMLElement, number>();
  let reader: ReturnType<typeof createPoseReader> | null = null;
  let pending: Job | null = null;
  // While a frame is in flight (two paints), newer requests collapse into the latest one.
  let queued: { t: number; engineMode: boolean; release: () => void } | null = null;
  let seq = 0;
  let failures = 0;
  let failedFrames = 0;
  let disabled: string | null = null;
  let disabledCode: string | null = null;
  // Capture failures end blur for good; a defect block lasts until the scene is scanned again.
  let failedForGood = false;
  const timings: number[] = [];
  let sampleMs = 0;
  let scanMs = 0;
  let fingerprint: MotionBlurFingerprint | null = null;
  const repainted = new Set<HTMLElement>();
  let scannedTimeline: unknown = undefined;
  let lastScan: HandedOffScan | null = null;
  let scanDefect: CaptureDefect | null = null;
  let faceNow: () => boolean = () => false;
  const loggedBackstops = new Set<string>();
  let wrapped = false;
  // Once the engine drives frames, paused-style requests come from the transport, not a user.
  let rendering = false;

  function moveRootThenResync(move: () => void): void {
    const scrolled = [root, ...root.querySelectorAll<HTMLElement>("*")]
      .filter((el) => el.scrollLeft !== 0 || el.scrollTop !== 0)
      .map((el) => ({ el, left: el.scrollLeft, top: el.scrollTop }));
    (host.ignoreMutations ?? ((write: () => void) => write()))(move);
    for (const { el, left, top } of scrolled) {
      el.scrollLeft = left;
      el.scrollTop = top;
    }
    host.seek(host.now(), true);
  }

  function wrap(): void {
    if (wrapped) return;
    moveRootThenResync(() => {
      root.before(src);
      src.append(root);
      markCaptured(root, form);
      src.after(out);
      document.head.append(hideRule);
    });
    // The output holds the last frame of the previous wrap: blank until this wrap draws its own.
    octx.setTransform(1, 0, 0, 1, 0, 0);
    octx.clearRect(0, 0, out.width, out.height);
    wrapped = true;
  }

  /** Back to plain DOM: drop any frame in flight, put the root where it was. */
  function unwrap(): void {
    queued?.release();
    queued = null;
    if (pending) {
      reveal(pending);
      pending.settle();
      pending = null;
    }
    if (!wrapped) return;
    wrapped = false;
    moveRootThenResync(() => {
      hideRule.remove();
      unmarkCaptured(root, form);
      src.before(root);
      src.remove();
      out.remove();
    });
  }

  const seek = (t: number): void => host.seek(t, !config.events);
  let readEvents = false;
  const measure = host.measure ?? host.seek;
  const readSeek = (t: number): void => measure(t, !readEvents);

  function discover(restoreTo: number): void {
    scannedTimeline = host.timeline();
    const duration = host.durationSeconds();
    const defects = createDefectScan(root, isAccelerated);
    const coverage = coverageSampler(root);
    const s0 = performance.now();
    const found = whileCallbacksMuted(host, config.events, () => {
      const scan = scanMovers({
        scene: root,
        durationSeconds: duration,
        fps: host.fps,
        seek: measure,
        events: config.events,
        onStep: (i, steps) => defects.sample(i, steps, (i / steps) * duration),
        onFast: coverage.sample,
      });
      seek(restoreTo);
      return scan;
    });
    readEvents = found.readEvents;
    scanDefect = defects.result();
    faceNow = defects.facesNow;
    movers = found.movers;
    pads = found.pads;
    repainted.clear();
    fingerprint = compositionFingerprint(root, movers, coverage.covered);
    reader = createPoseReader(root, found.dynamic);
    scanMs = Math.round(performance.now() - s0);
    lastScan = {
      timeline: scannedTimeline,
      discovery: { movers: found.movers, dynamic: found.dynamic, pads: found.pads },
      readEvents,
      fingerprint,
      scanMs,
    };
  }

  function frames(t: number, reads: number): { els: HTMLElement[]; frames: MoverFrame[] } {
    if (!reader) return { els: [], frames: [] };
    const poseReader = reader;
    return whileCallbacksMuted(host, readEvents, () =>
      readMoverFrames({
        movers,
        reader: poseReader,
        seek: readSeek,
        restore: readEvents ? undefined : host.holdFrame?.(),
        t,
        reads,
        ...shutterTimes(config.shutterDeg, config.phaseDeg, host.fps),
        taps: config.samples,
        pads,
        frameW: width,
        scene: root,
        frameH: height,
      }),
    );
  }

  const capture = (): void => {
    sctx.reset();
    sctx.drawElementImage(root, 0, 0);
  };
  const reveal = (job: Job): void => {
    returnToFrame(job);
    root.removeAttribute(ONLY_ATTR);
    for (const el of job.els) {
      el.removeAttribute(HIDE_ATTR);
      el.removeAttribute(MOVER_ATTR);
    }
  };
  /** Show the kept movers alone, on a transparent background, for the next paint. */
  const isolate = (job: Job): void => {
    root.setAttribute(ONLY_ATTR, "");
    job.els.forEach((el, i) => job.kept[i] && el.setAttribute(MOVER_ATTR, ""));
  };
  function seekToStill(job: Job): void {
    if (!job.back) {
      const restore = (readEvents ? undefined : host.holdFrame?.()) ?? readSeek;
      job.back = () => whileCallbacksMuted(host, readEvents, () => restore(job.t));
    }
    const at = job.stills[job.still] ?? job.t;
    whileCallbacksMuted(host, readEvents, () => readSeek(at));
  }
  function returnToFrame(job: Job): void {
    const back = job.back;
    if (!back) return;
    job.back = null;
    back();
    reader?.reset();
  }
  /** Ready the page for the job's first capture. */
  const prepare = (job: Job): void => {
    if (job.phase === "still") seekToStill(job);
    if (job.phase === "still" || job.phase === "movers") isolate(job);
  };
  /** Where each mover that repaints sits in the page as it is now, grown as its crop is. */
  function stillPoses(job: Job): Array<Affine | null> {
    reader?.reset();
    return job.frames.map((frame, i) => {
      const el = job.els[i];
      if (!reader || !el || !job.kept[i] || !frame.repaints) return null;
      const [ox, oy] = frame.origin ?? [0, 0];
      return translate(reader.pose(el), ox, oy);
    });
  }
  /** Swap to the background capture: kept movers hidden, the rest shown as usual. */
  const hideMovers = (job: Job): void => {
    root.removeAttribute(ONLY_ATTR);
    job.els.forEach((el, i) => {
      el.removeAttribute(MOVER_ATTR);
      if (job.kept[i]) el.setAttribute(HIDE_ATTR, "");
    });
  };

  /**
   * One step of the current frame, run on each paint (or by the engine's composite hook):
   * first capture the movers and crop their pixels, then hide them and, on the next paint,
   * capture the background and draw it with the trails. A frame with nothing moving is done
   * after the first capture. `finalStep` forces the frame to finish now (no further paint will
   * come), drawing trails over the sharp frame if the background was never captured.
   */
  function step(finalStep = false): void {
    const job = pending;
    if (!job || disabled || !job.armed) return;
    const t0 = performance.now();
    let done = true;
    try {
      done = captureAndDraw(job, finalStep);
      failures = 0;
    } catch (err) {
      onCaptureFailure(err);
    }
    job.ms += performance.now() - t0;
    if (!done && !disabled) {
      src.requestPaint();
      return;
    }
    timings.push(sampleMs + job.ms);
    if (timings.length > 600) timings.shift();
    finishJob(job);
  }

  function onCaptureFailure(err: unknown): void {
    failures++;
    swallow("runtime.captureMotionBlur.compose", err);
    countFailedFrame(err instanceof Error ? err.message : String(err));
    // A render never gives up mid-video: this frame shows the plain DOM, the next wraps again.
    if (rendering) unwrap();
    else if (failures >= MAX_FAILURES)
      disable(`capture failed ${failures} times in a row`, "capture-failures", true);
  }

  /** This paint's capture; false when another paint is still to come for this frame. */
  function captureAndDraw(job: Job, finalStep: boolean): boolean {
    capture();
    try {
      if (job.phase === "sharp") {
        compositor.draw(src, octx, job.frames, job.kept);
        return true;
      }
      if (finalStep) throw new Error(`the ${job.phase} capture did not arrive`);
      if (job.phase === "still") {
        compositor.cropStill(src, job.frames, job.kept, job.still, stillPoses(job));
        job.still++;
        if (job.still < job.stills.length) seekToStill(job);
        else {
          returnToFrame(job);
          job.phase = "movers";
        }
        return false;
      }
      if (job.phase === "movers") {
        compositor.crop(src, job.frames, job.kept);
        hideMovers(job);
        job.phase = "background";
        return false;
      }
      compositor.draw(src, octx, job.frames, job.kept, job.stills.length);
      return true;
    } finally {
      sctx.reset(); // the capture canvas sits under the output: keep its own bitmap empty
    }
  }

  /** End a frame (drawn or given up on) and start the newest frame requested meanwhile. */
  function finishJob(job: Job): void {
    reveal(job);
    if (pending === job) pending = null;
    job.settle();
    const next = queued;
    queued = null;
    if (next && !disabled) void start(next.t, next.engineMode).then(next.release);
    else next?.release();
  }
  const onPaint = (): void => step();

  function countFailedFrame(why: string): void {
    failedFrames++;
    if (failedFrames % LOG_EVERY === 1)
      console.info(`[motion-blur] capture failed (${failedFrames} so far): ${why}`);
  }

  // A tab that stops painting while the clock runs is not a broken capture: this frame is plain
  // DOM (root back in the page, movers revealed), the next tries again, and timeouts never count
  // toward giving up.
  function onPaintTimeout(job: Job): void {
    countFailedFrame(`no paint within ${PAINT_TIMEOUT_MS} ms`);
    unwrap();
    finishJob(job);
  }

  src.addEventListener("paint", onPaint);

  function disable(reason: string, code: string, forGood = false): void {
    if (disabled) return;
    disabled = reason;
    disabledCode = code;
    failedForGood = forGood;
    console.warn(`[motion-blur] off: ${reason}`);
    teardown();
  }

  function teardown(): void {
    src.removeEventListener("paint", onPaint);
    unwrap();
  }

  function clearDefectBlock(): void {
    if (!disabled || failedForGood) return;
    disabled = null;
    disabledCode = null;
    reader = null;
    lastScan = null;
    src.addEventListener("paint", onPaint);
  }

  function releaseStaleBlock(): void {
    if (disabled && host.timeline() !== scannedTimeline) clearDefectBlock();
  }

  /**
   * Request one blurred frame at `t`; resolves once it is drawn (or given up on). A frame still
   * in flight (between its two paints) is not abandoned: the request waits as the newest pending
   * one. An engine frame replaces it, since the engine waits on exactly this frame.
   */
  function paint(t: number, engineMode: boolean): Promise<void> {
    releaseStaleBlock();
    if (disabled) return Promise.resolve();
    if (engineMode) rendering = true;
    // A hidden tab paints nothing: rest on plain DOM instead of waiting on paints that never come.
    if (!rendering && document.visibilityState === "hidden") {
      unwrap();
      return Promise.resolve();
    }
    if (pending && !engineMode) {
      const previous = queued;
      return new Promise<void>((resolve) => {
        queued = {
          t,
          engineMode,
          release: () => {
            previous?.release();
            resolve();
          },
        };
      });
    }
    return start(t, engineMode);
  }

  function syncDensity(): void {
    const next = readDpr();
    if (next === dpr) return;
    dpr = next;
    for (const canvas of [src, out]) {
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
    }
    compositor = createCompositor(width, height, dpr);
  }

  /** Who should draw instead of capture: it turned itself off. */
  function handOff(): { defect: CaptureDefect; scan: HandedOffScan | null } | null {
    if (!disabled) return null;
    return {
      defect: { code: disabledCode ?? "capture-failures", reason: disabled },
      scan: lastScan && lastScan.timeline === host.timeline() ? lastScan : null,
    };
  }

  /** Scan when the timeline is new; true when the scan found a defect (blur is then off). */
  function blockedByScan(t: number): boolean {
    if (!reader || host.timeline() !== scannedTimeline) discover(t);
    if (scanDefect) disable(scanDefect.reason, scanDefect.code);
    return disabled !== null;
  }

  /** The scan decided the timeline; a defect it missed makes this one frame sharp. */
  function plainFrame(defect: CaptureDefect): Promise<void> {
    unwrap();
    failedFrames++;
    if (!loggedBackstops.has(defect.code)) {
      loggedBackstops.add(defect.code);
      console.info(`[motion-blur] sharp frame: ${defect.code} appeared after a clean scan`);
    }
    return Promise.resolve();
  }

  /** Still times for a frame where a kept mover repaints: one per pose read bounds the extra paints. */
  function stillsFor(
    t: number,
    els: HTMLElement[],
    frames: MoverFrame[],
    kept: boolean[],
    reads: number,
  ): number[] {
    const repaints = els.filter((el, i) => kept[i] && frames[i]?.repaints);
    for (const el of repaints) repainted.add(el);
    if (repaints.length === 0) return [];
    return stillTimes(t, shutterTimes(config.shutterDeg, config.phaseDeg, host.fps), reads);
  }

  function start(t: number, engineMode: boolean): Promise<void> {
    try {
      syncDensity();
      if (blockedByScan(t) || handOff()) return Promise.resolve();
      if (movers.length === 0) {
        unwrap();
        return Promise.resolve();
      }
      const late = findCaptureDefect(root, { isAccelerated, backface: faceNow() });
      if (late) return plainFrame(late);
      wrap();
      const s0 = performance.now();
      const reads = engineMode ? RENDER_READS : PREVIEW_READS;
      const next = frames(t, reads);
      const kept = compositor.plan(next.frames);
      const stills = stillsFor(t, next.els, next.frames, kept, reads);
      sampleMs = performance.now() - s0;
      if (pending) finishJob(pending);
      return new Promise<void>((resolve) => {
        const mine = ++seq;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const startTimer = (): void => {
          timer = wallSetTimeout(() => {
            if (pending?.seq === mine) onPaintTimeout(pending);
            else resolve();
          }, PAINT_TIMEOUT_MS);
        };
        pending = {
          seq: mine,
          t,
          els: next.els,
          frames: next.frames,
          kept,
          phase: firstPhase(stills, kept),
          stills,
          still: 0,
          back: null,
          armed: !engineMode,
          startTimer,
          ms: 0,
          settle: () => {
            wallClearTimeout(timer);
            resolve();
          },
        };
        if (!engineMode) prepare(pending);
        if (engineMode) return;
        startTimer();
        src.requestPaint();
      });
    } catch (err) {
      swallow("runtime.captureMotionBlur.paint", err);
      disable(err instanceof Error ? err.message : String(err), "capture-failures", true);
      return Promise.resolve();
    }
  }

  function report(): Report {
    const mean = timings.length ? timings.reduce((s, x) => s + x, 0) / timings.length : 0;
    return {
      state: disabled ? "off" : "on",
      tier: disabled ? null : "capture",
      reason: disabled,
      reasonCode: disabledCode,
      movers: movers.length,
      moverNames: movers.map(describe),
      repaintedMovers: repainted.size,
      scanMs,
      shutterDeg: config.shutterDeg,
      phaseDeg: config.phaseDeg,
      frames: timings.length,
      meanMs: Math.round(mean * 10) / 10,
      failures,
      failedFrames,
      fingerprint,
      readEvents,
    };
  }

  function probe(): Report {
    releaseStaleBlock();
    if (!disabled) blockedByScan(host.now());
    return report();
  }

  return {
    root,
    paint,
    probe,
    /** Paused in preview: show plain DOM so it can be selected. A render never rests. */
    rest: (): boolean => {
      if (rendering) return false;
      unwrap();
      return true;
    },
    arm: () => {
      if (!pending || pending.armed) return;
      pending.armed = true;
      prepare(pending);
      pending.startTimer();
      src.requestPaint();
    },
    /** Finish the current frame now: the engine's forced paint just ran. */
    finish: () => {
      if (pending) pending.armed = true;
      step(true);
    },
    teardown,
    suspend: unwrap,
    handOff,
    report,
    busy: (): boolean => pending !== null,
    rediscover: () => {
      reader = null;
      lastScan = null;
      clearDefectBlock();
    },
  };
}

type Active = Tier & {
  handOff?: () => { defect: CaptureDefect; scan: HandedOffScan | null } | null;
};
let instance: Active | null = null;
let activeHost: CaptureMotionBlurHost | null = null;
let activeConfig: Config | null = null;
/** The filter tier stands in for capture; a scene re-init tries capture again. */
let onFallback = false;
let fallbackEnabled = true;
let suspended = false;
let priorResolver: (() => boolean) | null = null;
let ourResolver: (() => boolean) | null = null;

/**
 * Read the root's opt-in and wrap (or unwrap) it. Called wherever the runtime (re)initialises
 * scene DOM; a repeat call on the same root only schedules a fresh mover scan.
 */
export function initCaptureMotionBlur(host: CaptureMotionBlurHost): void {
  const config = readConfig(host.root);
  const w = window as CompositeWindow;
  if (instance && (instance.root !== host.root || !config)) {
    instance.teardown();
    instance = null;
    delete w.__hfMotionBlur;
  }
  if (!config) return;
  if (instance && onFallback) {
    instance.teardown();
    instance = null;
    onFallback = false;
  }
  if (instance) {
    instance.rediscover();
    return;
  }
  activeHost = host;
  activeConfig = config;
  selectTier(host, config, w);
  bindApi(w, config);
}

const TIER_ATTRIBUTE: CaptureDefect = {
  code: "tier-attribute",
  reason: 'data-motion-blur-tier="filter"',
};

const TIER_AUTO: CaptureDefect = {
  code: "tier-auto",
  reason:
    'auto draws with the filter tier; data-motion-blur-tier="capture" streaks turns and zooms',
};

function filterReason(tier: Config["tier"], why: CaptureDefect | null): CaptureDefect | null {
  if (tier === "auto") return TIER_AUTO;
  return tier === "filter" ? TIER_ATTRIBUTE : why;
}

function selectTier(host: CaptureMotionBlurHost, config: Config, w: CompositeWindow): void {
  const form = htmlInCanvasForm();
  const why = unsupported(host.root);
  const choice = chooseTier({
    tier: config.tier,
    form: form !== null,
    defect: why,
    fallback: fallbackEnabled,
  });
  if (choice === "filter") startFallback(host, config, filterReason(config.tier, why));
  else if (choice === "capture" && form) instance = createInstance(host, config, form);
  else standDown(w, config, why);
}

function startFallback(
  host: CaptureMotionBlurHost,
  config: Config,
  why: CaptureDefect | null,
): void {
  const reason = why ?? {
    code: "unsupported-browser",
    reason: "html-in-canvas (drawElementImage) is unavailable in this browser",
  };
  instance = createFilterTier(host, config, reason);
  onFallback = true;
  console.info(
    `[motion-blur] filter fallback: ${reason.reason} (Chrome ${chromeMajor() ?? "unknown"})`,
  );
}

/** Blur is off for good on this page (the renderer said so): report why, draw nothing. */
function standDown(w: CompositeWindow, config: Config, why: CaptureDefect | null): void {
  console.info(`[motion-blur] off: ${why?.reason ?? null} (Chrome ${chromeMajor() ?? "unknown"})`);
  const report = (): Report => offReport(config, why);
  w.__hfMotionBlur = { report, probe: report, suspend: suspendCaptureMotionBlur };
}

function offReport(config: Config, why: CaptureDefect | null): Report {
  return {
    state: "off",
    tier: null,
    reason: why?.reason ?? null,
    reasonCode: why?.code ?? null,
    movers: 0,
    moverNames: [],
    repaintedMovers: 0,
    scanMs: 0,
    shutterDeg: config.shutterDeg,
    phaseDeg: config.phaseDeg,
    frames: 0,
    meanMs: 0,
    failures: 0,
    failedFrames: 0,
    fingerprint: null,
    readEvents: false,
  };
}

function bindApi(w: CompositeWindow, config: Config): void {
  if (!instance) return;
  w.__hfMotionBlur = {
    report: () => instance?.report() ?? offReport(config, null),
    probe: () => {
      instance?.probe();
      settleTier();
      return instance?.probe() ?? offReport(config, null);
    },
    suspend: suspendCaptureMotionBlur,
  };
}

/** A scan that found a defect turned capture off for this timeline: draw with filters instead. */
function settleTier(): void {
  const handoff = instance?.handOff?.();
  if (!fallbackEnabled || !instance || !handoff || !activeHost || !activeConfig) return;
  instance.teardown();
  instance = createFilterTier(activeHost, activeConfig, handoff.defect, handoff.scan);
  onFallback = true;
  console.info(`[motion-blur] filter fallback: ${handoff.defect.reason}`);
}

/**
 * Draw the blurred frame for `t` after a seek or a playback tick. In preview only playback blurs:
 * a paused request (no `playing`) unwraps the composition instead and returns null. In engine
 * mode it also claims the engine's
 * page-composite step, composing with whoever already holds it, so a render frame is complete
 * before the screenshot even if no paint event fired. Returns the frame's completion.
 */
export function paintCaptureMotionBlur(
  t: number,
  options?: { engineMode?: boolean; playing?: boolean },
): Promise<void> | null {
  if (!instance || suspended) return null;
  const engineMode = options?.engineMode === true;
  if (!engineMode && !options?.playing && instance.rest()) return null;
  let done = instance.paint(t, engineMode);
  if (instance.handOff?.()) {
    settleTier();
    if (!engineMode && !options?.playing && instance.rest()) return null;
    done = instance.paint(t, engineMode);
  }
  // Nothing in flight (nothing moves, or blur turned off): leave the engine's composite step idle.
  if (engineMode && instance.busy()) armPageComposite();
  return done;
}

export function setMotionBlurPreviewQuality(level: number): void {
  setFilterPreviewQuality(level);
}

export function motionBlurLighterLevels(): readonly number[] {
  if (!instance || !onFallback || suspended) return [];
  return instance.report().movers > 0 ? FILTER_LIGHTER_LEVELS : [];
}

/** True while a blurred frame is between its two captures: the page must hold still. */
export function captureMotionBlurBusy(): boolean {
  return instance?.busy() ?? false;
}

/** Start capturing a deferred engine frame: the page (injected video frames included) is final. */
export function releaseCaptureMotionBlurFrame(): void {
  instance?.arm();
}

function armPageComposite(): void {
  const w = window as CompositeWindow;
  const current = w.__hf_page_composite_resolve;
  if (current !== ourResolver) {
    priorResolver = typeof current === "function" ? current : null;
    ourResolver = () => {
      if (priorResolver) priorResolver();
      // The engine's forced paint has just run, so the paint records are valid here even if
      // no paint event reached us; compose() is a no-op when the event already drew the frame.
      instance?.finish();
      w.__hf_page_composite_pending = false;
      return true;
    };
    w.__hf_page_composite_resolve = ourResolver;
  }
  w.__hf_page_composite_pending = true;
}

/** Stop wrapping and painting for the rest of the page's life; the reported decision stays. */
function suspendCaptureMotionBlur(): void {
  suspended = true;
  instance?.suspend();
}

export function teardownCaptureMotionBlur(): void {
  instance?.teardown();
  instance = null;
  activeHost = null;
  activeConfig = null;
  onFallback = false;
  suspended = false;
  const w = window as CompositeWindow;
  delete w.__hfMotionBlur;
  if (ourResolver && w.__hf_page_composite_resolve === ourResolver) {
    if (priorResolver) w.__hf_page_composite_resolve = priorResolver;
    else delete w.__hf_page_composite_resolve;
    w.__hf_page_composite_pending = false;
  }
  priorResolver = null;
  ourResolver = null;
}

/** Test-only: drop module state between cases. */
export function resetCaptureMotionBlurForTests(): void {
  teardownCaptureMotionBlur();
  setFilterPreviewQuality(1);
}

/** Test-only: judge the capture tier alone, without the filter fallback taking over. */
export function setFilterFallbackForTests(on: boolean): void {
  fallbackEnabled = on;
}
