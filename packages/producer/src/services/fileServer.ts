// fallow-ignore-file code-duplication complexity
/**
 * File Server for Render Mode
 *
 * Lightweight HTTP server that serves the project directory inside Docker.
 * Key responsibility: inject the verified Hyperframe runtime + render mode extension
 * into index.html on-the-fly, so Puppeteer can load the composition with
 * all relative URLs (compositions, CSS, JS, assets) resolving correctly.
 */

import { answerFailedRoute, responseBody } from "@hyperframes/core/failed-response";
import { referencedFontResponse } from "@hyperframes/share/referencedFont.mjs";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import {
  answerOwnLoopbackHostOnly,
  answerPageLoadsFromOwnOriginOnly,
  refuseSignInReturns,
  boundedPageText,
  CAPTURE_OVERRIDE_DEFAULTS,
  settleOnBrowserSafePort,
  withCaptureDefaults,
  type CaptureOverrides,
} from "@hyperframes/engine";
import type { IncomingMessage } from "node:http";
import {
  existsSync,
  realpathSync,
  statSync,
  createReadStream,
  openSync,
  fstatSync,
  closeSync,
  constants,
  readFile,
} from "node:fs";
import { promisify } from "node:util";

import { join, extname, resolve, sep } from "node:path";
import { injectScriptsAtHeadStart, injectScriptsIntoHtml } from "@hyperframes/core/compiler";
import { markForAnotherSite } from "@hyperframes/core/compiler/html-document";
import { serviceWorkerScriptFetch } from "@hyperframes/core/studio-preview-mark";
import { fpsToNumber, type Fps, terminalText } from "@hyperframes/core";
import { isPrivateFileUnder, isStudioPrivatePath } from "@hyperframes/core/safe-path";
import { stripSdrPngColourTags } from "@hyperframes/core/compiler/png-colour-tags";
import { openRangeEnd } from "@hyperframes/studio-server/media-range";
import { getVerifiedHyperframeRuntimeSource } from "./hyperframeRuntimeLoader.js";
import { servedPath } from "./servedPath.js";
import { existingInAnyUnicodeForm } from "@hyperframes/parsers/asset-resolution";
import { getHfEarlyStub } from "../generated/hf-early-stub-inline.js";
import { defaultLogger, type ProducerLogger } from "../logger.js";
import { refusesOutsideLink } from "../utils/paths.js";

const readFileAsync = promisify(readFile);

export { injectScriptsAtHeadStart };

type PathModuleLike = {
  resolve: (...segments: string[]) => string;
  sep: string;
};

type IsPathInsideOptions = {
  resolveSymlinks?: boolean;
  /**
   * Path module used for resolution and separator comparison. Defaults to
   * `node:path` for the running platform. Tests inject `path.win32` /
   * `path.posix` to exercise cross-platform behavior on a single OS.
   */
  pathModule?: PathModuleLike;
};

/**
 * Returns true iff `child` is the same as, or nested inside, `parent` after
 * path normalization. Used to reject path-traversal attempts (e.g.
 * GET `/../etc/passwd`) before opening any file.
 *
 * `path.join(root, "..")` normalizes traversal segments and can escape `root`
 * entirely, so the join return value alone is not a safe guard. Callers must
 * resolve both sides and compare prefixes with the platform separator
 * appended to `parent` to avoid `/foo` matching `/foobar`.
 *
 * Exported for unit tests; not part of the public package surface.
 */
export function isPathInside(
  child: string,
  parent: string,
  options: IsPathInsideOptions = {},
): boolean {
  const { resolveSymlinks = false, pathModule } = options;
  const resolveFn = pathModule?.resolve ?? resolve;
  const separator = pathModule?.sep ?? sep;
  const resolvedChild = resolveFn(child);
  const resolvedParent = resolveFn(parent);
  const normalizedChild =
    resolveSymlinks && existsSync(resolvedChild)
      ? realpathSync.native(resolvedChild)
      : resolvedChild;
  const normalizedParent =
    resolveSymlinks && existsSync(resolvedParent)
      ? realpathSync.native(resolvedParent)
      : resolvedParent;
  if (normalizedChild === normalizedParent) return true;
  const parentWithSep = normalizedParent.endsWith(separator)
    ? normalizedParent
    : normalizedParent + separator;
  return normalizedChild.startsWith(parentWithSep);
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".cube": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/vnd.microsoft.icon",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

/**
 * Result of parsing a `Range:` request header against a known total size.
 *
 * - `kind: "satisfiable"`: `start <= end < size`. The response should be 206
 *   with `Content-Range: bytes start-end/size` and the sliced body.
 * - `kind: "unsatisfiable"`: the header was syntactically valid (`bytes=...`)
 *   but the resolved range falls outside `[0, size)` (e.g. `start >= size`,
 *   `end < start`, or a suffix request on a zero-byte file). Per RFC 7233
 *   the response should be 416 with `Content-Range: bytes (asterisk)/size`.
 * - `kind: "absent"`: there is no `Range:` header on the request, or it is
 *   syntactically malformed, uses a non-`bytes` unit, or requests multiple
 *   ranges. RFC 7233 allows ignoring such headers and serving the full body
 *   with a 200, which is what callers should do.
 */
export type RangeRequest =
  | { kind: "satisfiable"; start: number; end: number }
  | { kind: "unsatisfiable" }
  | { kind: "absent" };

/**
 * Parse a single-range `Range:` request header per RFC 7233 §2.1.
 *
 * Supports the three forms of `bytes=...`:
 *   - `bytes=START-END`: closed range, both bounds inclusive.
 *   - `bytes=start-`: open-ended, from start to EOF (audio/video: see `openRangeEnd`).
 *   - `bytes=-SUFFIX`: last SUFFIX bytes.
 *
 * Multi-range requests (`bytes=0-99,200-299`) are treated as `absent`. The
 * caller serves the full body with 200. The hyperframes producer's use case
 * (Chrome `<video>` seeks, range-aware media stack) only ever issues single
 * ranges, so we don't take on the multipart-byteranges complexity here.
 *
 * Exported for unit tests; not part of the public package surface.
 */
export function parseRangeHeader(
  header: string | null | undefined,
  size: number,
  contentType = "application/octet-stream",
): RangeRequest {
  if (!header) return { kind: "absent" };
  const match = /^\s*bytes\s*=\s*(.*?)\s*$/i.exec(header);
  if (!match) return { kind: "absent" };
  const specList = match[1];
  if (!specList || specList.includes(",")) {
    // Multi-range: bail to full-body 200 rather than reassemble
    // multipart/byteranges. Single-range is the only shape we serve.
    return { kind: "absent" };
  }
  const dashIdx = specList.indexOf("-");
  if (dashIdx < 0) return { kind: "absent" };
  const rawStart = specList.slice(0, dashIdx).trim();
  const rawEnd = specList.slice(dashIdx + 1).trim();

  // Suffix form: `bytes=-N` returns the last N bytes.
  if (rawStart === "" && rawEnd !== "") {
    if (!/^\d+$/.test(rawEnd)) return { kind: "absent" };
    const suffixLen = Number(rawEnd);
    if (!Number.isFinite(suffixLen)) return { kind: "absent" };
    if (size === 0 || suffixLen === 0) return { kind: "unsatisfiable" };
    const start = Math.max(0, size - suffixLen);
    return { kind: "satisfiable", start, end: size - 1 };
  }

  if (!/^\d+$/.test(rawStart)) return { kind: "absent" };
  const start = Number(rawStart);
  if (!Number.isFinite(start)) return { kind: "absent" };

  // Open-ended form: `bytes=start-` returns from start to EOF, or one bounded piece of audio/video.
  if (rawEnd === "") {
    if (start >= size) return { kind: "unsatisfiable" };
    return { kind: "satisfiable", start, end: openRangeEnd(start, size - 1, contentType) };
  }

  // Closed form: `bytes=START-END`
  if (!/^\d+$/.test(rawEnd)) return { kind: "absent" };
  const requestedEnd = Number(rawEnd);
  if (!Number.isFinite(requestedEnd)) return { kind: "absent" };
  if (requestedEnd < start) return { kind: "unsatisfiable" };
  if (start >= size) return { kind: "unsatisfiable" };
  // Clamp the end to the last valid byte.
  const end = Math.min(requestedEnd, size - 1);
  return { kind: "satisfiable", start, end };
}

/**
 * Page-side virtual-time shim, installed before page scripts on every render path.
 * Holds Date.now, performance.now, rAF and later timers at the seek time, and seeds Math.random and
 * crypto.getRandomValues from it, so a re-render repeats. Draws at page load or inside a frame also match
 * across worker counts; a value resolved on a tween's first render depends on the frame a worker reaches first.
 */
const VIRTUAL_TIME_SHIM = String.raw`(function() {
  if (window.__HF_VIRTUAL_TIME__) return;

  var virtualNowMs = 0;
  var rafId = 1;
  var rafQueue = [];
  var OriginalDate = Date;
  var originalSetTimeout = window.setTimeout.bind(window);
  var originalClearTimeout = window.clearTimeout.bind(window);
  var originalSetInterval = window.setInterval.bind(window);
  var originalClearInterval = window.clearInterval.bind(window);
  var originalRequestAnimationFrame = window.requestAnimationFrame
    ? window.requestAnimationFrame.bind(window)
    : null;
  var originalCancelAnimationFrame = window.cancelAnimationFrame
    ? window.cancelAnimationFrame.bind(window)
    : null;

  // Seeded Math.random / crypto.getRandomValues, keyed by virtual time.
  // Mulberry32: single uint32 state, deterministic, fast.
  var rngState = 0;
  function mulberry32() {
    rngState |= 0; rngState = (rngState + 0x6D2B79F5) | 0;
    var t = rngState;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function reseedRngFromTime(ms) {
    var ms32 = Math.max(0, Math.floor(Number(ms) || 0)) | 0;
    // Knuth's multiplicative hash + golden-ratio offset gives a well-
    // distributed seed even for frame 0 (otherwise rngState=0 degenerates
    // the PRNG's first few outputs).
    rngState = (Math.imul(ms32, -1640531527) + 0x9E3779B9) | 0;
  }
  reseedRngFromTime(0);
  try {
    Math.random = function() { return mulberry32(); };
  } catch (e) {}
  if (window.crypto && typeof window.crypto.getRandomValues === "function") {
    try {
      var __seededGetRandomValues = function(arr) {
        if (!arr || typeof arr.byteLength !== "number" || !arr.buffer) return arr;
        var byteLen = arr.byteLength;
        if (byteLen <= 0) return arr;
        var view = new DataView(arr.buffer, arr.byteOffset, byteLen);
        var i = 0;
        for (; i + 4 <= byteLen; i += 4) {
          var word = ((mulberry32() * 4294967296) >>> 0);
          view.setUint32(i, word, true);
        }
        for (; i < byteLen; i++) {
          view.setUint8(i, (mulberry32() * 256) | 0);
        }
        return arr;
      };
      window.crypto.getRandomValues = __seededGetRandomValues;
    } catch (e) {}
  }

  var seekEpoch = 0;
  var activeEntry = null;
  var RAF_DRAIN_MAX_TURNS = 64;
  var RAF_DRAIN_MAX_CALLBACKS = 2048;
  var RAF_DRAIN_MAX_RERUNS = 16;
  var RAF_LINEAGE_MAX_ANCESTORS = 64;
  var lastDrainStats = { turns: 0, ran: 0, pending: 0 };
  var seekCycleArmed = false;
  // A seek boundary: the incoming epoch starts. __hf.seek arms it through
  // beginSeek BEFORE renderSeek so callbacks queued by seek hooks (e.g. a
  // timeline onUpdate deferring a DOM update) carry the incoming epoch;
  // seekers with no renderSeek step (same-origin child frames driven
  // straight through seekToTime) roll the boundary inside seekToTime.
  function rollSeekBoundary() {
    seekEpoch++;
  }
  function runRafEntries(current, viaDrain) {
    var ran = 0;
    for (var i = 0; i < current.length; i++) {
      var entry = current[i];
      if (entry.cancelled) continue;
      var prevActive = activeEntry;
      activeEntry = entry;
      try {
        entry.callback(virtualNowMs);
      } catch {}
      activeEntry = prevActive;
      if (viaDrain) entry.lineage.drainRuns++;
      ran++;
    }
    return ran;
  }
  // One rAF turn: every queued callback runs exactly once. seekToTime calls
  // only this, so a self-rescheduling callback still advances one turn per
  // rendered frame, identical to a real frame boundary.
  function flushAnimationFrame() {
    var current = rafQueue.slice();
    rafQueue.length = 0;
    var ran = runRafEntries(current, false);
    lastDrainStats = { turns: ran ? 1 : 0, ran: ran, pending: rafQueue.length };
  }
  // An entry is deferred (left queued for the next frame) when the drain
  // cannot safely settle it early: its registration lineage was born in an
  // earlier seek (an established loop keeps its one-turn-per-seek rate), or
  // the lineage spent its drain allowance. A lineage is per registration,
  // not per callback: a function re-requested in a later seek opens a fresh
  // lineage and settles; everything else is fresh deferred work and runs to
  // quiescence at the current virtual time.
  function isDeferred(entry) {
    var lineage = entry.lineage;
    return lineage.epoch < seekEpoch || lineage.drainRuns >= RAF_DRAIN_MAX_RERUNS;
  }
  // The capture path's drain, called after the seek's own flush. A deferred
  // DOM update can legitimately chain through several rAF turns at one
  // authored time, so fresh work runs to quiescence here while the
  // turn/execution caps bound queues that never converge.
  function drainAnimationFrames(maxTurns, maxCallbacks) {
    var turnCap = Math.max(0, Math.floor(Number(maxTurns))) || RAF_DRAIN_MAX_TURNS;
    var ranCap = Math.max(0, Math.floor(Number(maxCallbacks))) || RAF_DRAIN_MAX_CALLBACKS;
    var turns = 0;
    var ran = 0;
    while (rafQueue.length > 0 && turns < turnCap && ran < ranCap) {
      var width = Math.min(rafQueue.length, ranCap - ran);
      var current = rafQueue.splice(0, width);
      var due = [];
      for (var i = 0; i < current.length; i++) {
        var entry = current[i];
        if (entry.cancelled) continue;
        if (isDeferred(entry)) rafQueue.push(entry);
        else due.push(entry);
      }
      if (!due.length) break;
      ran += runRafEntries(due, true);
      turns++;
    }
    lastDrainStats = { turns: turns, ran: ran, pending: rafQueue.length };
    return lastDrainStats;
  }

  function VirtualDate() {
    var args = Array.prototype.slice.call(arguments);
    if (!(this instanceof VirtualDate)) {
      return OriginalDate.apply(null, args.length ? args : [virtualNowMs]);
    }
    var instance = args.length ? new (Function.prototype.bind.apply(OriginalDate, [null].concat(args)))() : new OriginalDate(virtualNowMs);
    Object.setPrototypeOf(instance, VirtualDate.prototype);
    return instance;
  }

  VirtualDate.prototype = OriginalDate.prototype;
  Object.setPrototypeOf(VirtualDate, OriginalDate);
  VirtualDate.now = function() { return virtualNowMs; };
  VirtualDate.parse = OriginalDate.parse.bind(OriginalDate);
  VirtualDate.UTC = OriginalDate.UTC.bind(OriginalDate);

  try {
    Object.defineProperty(window, "Date", {
      configurable: true,
      writable: true,
      value: VirtualDate,
    });
  } catch {}

  if (window.performance && typeof window.performance.now === "function") {
    try {
      Object.defineProperty(window.performance, "now", {
        configurable: true,
        value: function() { return virtualNowMs; },
      });
    } catch {}
  }

  // Registration lineage decides what the drain may settle. Each entry
  // carries its lineage ({epoch, drainRuns}, shared by every link of one
  // invocation) plus a bounded, callback-deduped list of ancestor records
  // for cycle detection (a queued entry retains at most
  // RAF_LINEAGE_MAX_ANCESTORS records, not the whole history of seeks).
  // Outside callbacks the registration opens a fresh lineage born at the
  // seek it first runs in: the current epoch when the boundary is armed
  // (beginSeek ran), the incoming epoch between seeks, or epoch 0 before
  // any seek so page-load work keeps its deferred pace. Inside a running
  // callback the edge is read like a graph: re-registering an ancestor
  // closes a registration cycle (a perpetual loop) and the new link joins
  // the loop's lineage; anything else is spawned work (a perpetual driver
  // like a tween ticker deferring DOM updates mid-seek) and opens a fresh
  // lineage at the seek in progress so the drain can settle it.
  function registrationContext(callback) {
    var parent = activeEntry;
    if (!parent) {
      var epoch = seekEpoch;
      if (epoch > 0 && !seekCycleArmed) epoch = seekEpoch + 1;
      return { lineage: { epoch: epoch, drainRuns: 0 }, ancestors: null };
    }
    var records = parent.ancestors;
    var last = records[records.length - 1];
    if (last.callback === callback) {
      var earlier = false;
      for (var j = 0; j < records.length - 1; j++) {
        if (records[j].callback === callback) { earlier = true; break; }
      }
      if (!earlier) return { lineage: last.lineage, ancestors: records };
    }
    var lineage = null;
    var next = [];
    var first = records.length - (RAF_LINEAGE_MAX_ANCESTORS - 1);
    if (first < 0) first = 0;
    for (var i = first; i < records.length; i++) {
      var record = records[i];
      if (record.callback === callback) lineage = record.lineage;
      else next.push(record);
    }
    if (!lineage) lineage = { epoch: seekEpoch, drainRuns: 0 };
    next.push({ callback: callback, lineage: lineage });
    return { lineage: lineage, ancestors: next };
  }

  window.requestAnimationFrame = function(callback) {
    if (typeof callback !== "function") return 0;
    var context = registrationContext(callback);
    var entry = {
      id: rafId++,
      callback: callback,
      cancelled: false,
      lineage: context.lineage,
      ancestors: context.ancestors || [{ callback: callback, lineage: context.lineage }],
    };
    rafQueue.push(entry);
    return entry.id;
  };
  window.cancelAnimationFrame = function(id) {
    for (var i = 0; i < rafQueue.length; i++) {
      if (rafQueue[i].id === id) {
        rafQueue[i].cancelled = true;
      }
    }
  };

  // Timers set once rendering has started run on film time: each seek fires every timer due by then, in
  // due order. Until a seek after the page reports ready, timers keep the wall clock: setup code waits on
  // them while the renderer may already be seeking.
  var rendering = false;
  var timerQueue = [];
  var nextTimerId = 1000000000;
  var firingDepth = 0;
  function addTimer(callback, delay, args, repeats) {
    // A timer set from a firing timer waits at least 1 ms, so a zero-delay chain cannot stall a seek.
    var ms = Math.max(firingDepth > 0 ? 1 : 0, Number(delay) || 0);
    var entry = { id: nextTimerId++, callback: callback, args: args, due: virtualNowMs + ms, every: repeats ? Math.max(1, ms) : 0, cancelled: false };
    timerQueue.push(entry);
    return entry.id;
  }
  function cancelTimer(id) {
    for (var i = 0; i < timerQueue.length; i++) {
      if (timerQueue[i].id === id) {
        timerQueue[i].cancelled = true;
        return true;
      }
    }
    return false;
  }
  function fireDueTimers(untilMs) {
    // Frame times are fractional, so a timer due on a frame lands a rounding error past it; it still fires on it.
    untilMs += 0.000001;
    while (true) {
      var next = null;
      for (var i = 0; i < timerQueue.length; i++) {
        var candidate = timerQueue[i];
        if (!candidate.cancelled && candidate.due <= untilMs && (next === null || candidate.due < next.due)) next = candidate;
      }
      if (next === null) break;
      var dueMs = next.due;
      if (next.every) next.due += next.every;
      else next.cancelled = true;
      virtualNowMs = dueMs;
      firingDepth++;
      try {
        next.callback.apply(window, next.args);
      } catch (err) {
        originalSetTimeout(function() { throw err; }, 0);
      }
      firingDepth--;
    }
    timerQueue = timerQueue.filter(function(entry) { return !entry.cancelled; });
  }
  window.setTimeout = function(callback, delay) {
    if (!rendering || typeof callback !== "function") return originalSetTimeout.apply(null, arguments);
    return addTimer(callback, delay, Array.prototype.slice.call(arguments, 2), false);
  };
  window.setInterval = function(callback, delay) {
    if (!rendering || typeof callback !== "function") return originalSetInterval.apply(null, arguments);
    return addTimer(callback, delay, Array.prototype.slice.call(arguments, 2), true);
  };
  window.clearTimeout = function(id) {
    if (!cancelTimer(id)) originalClearTimeout(id);
  };
  window.clearInterval = function(id) {
    if (!cancelTimer(id)) originalClearInterval(id);
  };

  function seekToTime(nextTimeMs) {
    var safeTimeMs = Math.max(0, Number(nextTimeMs) || 0);
    // One seek boundary per top-level seek: __hf.seek arms it through beginSeek
    // before renderSeek so callbacks queued by seek hooks (e.g. a timeline
    // onUpdate deferring a DOM update) carry the incoming epoch, while seekers
    // with no renderSeek step (same-origin child frames driven straight through
    // seekToTime) roll it here, before any timer or rAF callback runs at this
    // seek. runSeek recursion (first-frame pre-pass) skips this so a
    // pre-pass plus its main flush stay one seek epoch.
    if (seekCycleArmed) seekCycleArmed = false;
    else rollSeekBoundary();
    return runSeek(safeTimeMs);
  }

  function runSeek(safeTimeMs) {
    if (!rendering && window.__renderReady === true) {
      rendering = true;
      // A worker whose first frame is past the start plays the film's first frame first, so timers the
      // page starts there keep the schedule a one-worker render gives them.
      if (safeTimeMs > 0) runSeek(0);
    }
    reseedRngFromTime(safeTimeMs);
    fireDueTimers(safeTimeMs);
    virtualNowMs = safeTimeMs;
    flushAnimationFrame();
    return virtualNowMs;
  }

  window.__HF_VIRTUAL_TIME__ = {
    originalSetTimeout: originalSetTimeout,
    originalClearTimeout: originalClearTimeout,
    originalSetInterval: originalSetInterval,
    originalClearInterval: originalClearInterval,
    originalRequestAnimationFrame: originalRequestAnimationFrame,
    originalCancelAnimationFrame: originalCancelAnimationFrame,
    // Stats for the most recent rAF step (the seek's flush or an explicit
    // drain), so the capture path can tell whether deferred work ran at the
    // current virtual time.
    get lastDrain() {
      return lastDrainStats;
    },
    drainAnimationFrames: function(maxTurns, maxCallbacks) {
      return drainAnimationFrames(maxTurns, maxCallbacks);
    },
    beginSeek: function() {
      if (seekCycleArmed) return;
      seekCycleArmed = true;
      rollSeekBoundary();
    },
    seekToTime: seekToTime,
    getTime: function() {
      return virtualNowMs;
    },
  };
})();`;

/**
 * Render mode extension -- adds renderSeek() for frame-accurate seeking
 * without media sync (videos are replaced with frame images during render).
 */
const RENDER_SEEK_DIAGNOSTICS = process.env.PRODUCER_DEBUG_SEEK_DIAGNOSTICS === "true";

export function resolveRenderFpsConfig(fps: Fps | undefined): {
  value: number;
  source: "render-options" | "default";
  fallbackReason?: "missing" | "invalid";
} {
  if (!fps) return { value: 30, source: "default", fallbackReason: "missing" };
  const value = fpsToNumber(fps);
  if (!Number.isFinite(value) || value <= 0) {
    return { value: 30, source: "default", fallbackReason: "invalid" };
  }
  return { value, source: "render-options" };
}

function buildRenderModeScript(fps: Fps | undefined, overrides: CaptureOverrides): string {
  const renderFps = resolveRenderFpsConfig(fps);
  const seekMode = overrides.strictBoundarySeek === true ? "strict-boundary" : "preview-phase";
  const seekStep = Math.max(1 / 600, overrides.seekStep ?? CAPTURE_OVERRIDE_DEFAULTS.seekStep);
  const seekOffsetFraction = Math.max(
    0,
    Math.min(0.95, overrides.seekOffsetFraction ?? CAPTURE_OVERRIDE_DEFAULTS.seekOffsetFraction),
  );
  return `(function() {
  var __realSetTimeout =
    window.__HF_VIRTUAL_TIME__ && typeof window.__HF_VIRTUAL_TIME__.originalSetTimeout === "function"
      ? window.__HF_VIRTUAL_TIME__.originalSetTimeout
      : window.setTimeout.bind(window);
  var __seekMode = ${JSON.stringify(seekMode)};
  var __seekDiagnostics = ${RENDER_SEEK_DIAGNOSTICS ? "true" : "false"};
  var __seekStep = ${seekStep};
  var __seekOffsetFraction = ${seekOffsetFraction};
  var __renderFps = ${renderFps.value};
  var __renderFpsSource = ${JSON.stringify(renderFps.source)};
  var __renderFpsFallbackReason = ${JSON.stringify(renderFps.fallbackReason ?? null)};
  window.__HF_EXPORT_RENDER_SEEK_CONFIG = {
    mode: __seekMode,
    diagnostics: __seekDiagnostics,
    step: __seekStep,
    offsetFraction: __seekOffsetFraction,
    fps: __renderFps,
    fpsSource: __renderFpsSource,
    fpsFallbackReason: __renderFpsFallbackReason || undefined,
    owner: "runtime",
  };
  function installMediaFallbackPlayer() {
    if (document.querySelector('[data-composition-id]')) return false;
    var mediaEls = Array.from(document.querySelectorAll('video, audio'));
    if (!mediaEls.length) return false;

    var isPlaying = false;
    var currentTime = 0;
    function fallbackDuration() {
      var maxDuration = 0;
      for (var i = 0; i < mediaEls.length; i++) {
        var d = Number(mediaEls[i].duration);
        if (isFinite(d) && d > maxDuration) maxDuration = d;
      }
      return Math.max(0, maxDuration);
    }
    function syncFallbackMedia(time, playing) {
      for (var i = 0; i < mediaEls.length; i++) {
        var media = mediaEls[i];
        var existing = Number(media.currentTime) || 0;
        if (Math.abs(existing - time) > 0.3) {
          try { media.currentTime = time; } catch (e) {}
        }
        if (playing) {
          if (media.paused) {
            media.play().catch(function() {});
          }
        } else if (!media.paused) {
          media.pause();
        }
      }
    }

    var basePlayer = window.__player && typeof window.__player === 'object' ? window.__player : {};
    window.__player = {
      ...basePlayer,
      _timeline: null,
      play: function() {
        isPlaying = true;
        syncFallbackMedia(currentTime, true);
      },
      pause: function() {
        isPlaying = false;
        syncFallbackMedia(currentTime, false);
      },
      seek: function(time) {
        var safeTime = Math.max(0, Number(time) || 0);
        currentTime = safeTime;
        isPlaying = false;
        syncFallbackMedia(safeTime, false);
      },
      renderSeek: function(time) {
        var safeTime = Math.max(0, Number(time) || 0);
        currentTime = safeTime;
        isPlaying = false;
        syncFallbackMedia(safeTime, false);
      },
      getTime: function() {
        var primary = mediaEls[0];
        if (!primary) return currentTime;
        var t = Number(primary.currentTime);
        return isFinite(t) ? t : currentTime;
      },
      getDuration: function() {
        return fallbackDuration();
      },
      isPlaying: function() {
        return isPlaying;
      },
    };
    window.__playerReady = true;
    // Media-fallback player has no timeline to bind, so render-ready is immediate.
    // init.ts defers __renderReady until the timeline is bound (a different runtime).
    window.__renderReady = true;
    return true;
  }

  function waitForPlayer() {
    var hasComposition = Boolean(document.querySelector('[data-composition-id]'));
    if (hasComposition) {
      if (window.__player && typeof window.__player.renderSeek === "function") {
        window.__playerReady = true;
        return;
      }
      __realSetTimeout(waitForPlayer, 50);
      return;
    }
    if (installMediaFallbackPlayer()) {
      return;
    }
    __realSetTimeout(waitForPlayer, 50);
  }
  waitForPlayer();
})();`;
}

/**
 * Early stub: ensures `window.__hf` exists *before* any user `<script>` in
 * `<body>` executes, and batches GSAP timeline construction via
 * requestAnimationFrame to prevent the main-thread hang described in
 * https://github.com/heygen-com/hyperframes/issues/1231.
 *
 * Source: packages/producer/stubs/hf-early-stub.ts
 * Generated: packages/producer/src/generated/hf-early-stub-inline.ts
 * Injected at the very start of `<head>` so it runs before all other scripts.
 */
const HF_EARLY_STUB = getHfEarlyStub();

/**
 * Page-side compositing opt-in flag stub.
 *
 * When the engine is launched with `enablePageSideCompositing: true`, the
 * orchestrator injects this stub into the very top of every served HTML
 * page. The flag is read by `@hyperframes/shader-transitions`' engine-mode
 * `init()` to switch from the default opacity-flip mode (which leaves
 * shader blending to the Node side via the hf#677 layered pipeline) to a
 * page-side WebGL compositor that runs the shader inside Chrome and
 * exposes a single opaque RGB frame for the engine to capture.
 *
 * Sentinel ONLY — no logic here. The compositor itself ships inside
 * `@hyperframes/shader-transitions` and is loaded by the composition's
 * regular script bundle.
 *
 * Default OFF: when the flag is not set, behavior is byte-identical to
 * the existing layered path.
 */
export const HF_PAGE_SIDE_COMPOSITING_STUB = `(function() {
  if (typeof window === "undefined") return;
  window.__HF_PAGE_SIDE_COMPOSITING__ = true;
})();`;

/**
 * Bridge script: maps window.__player (Hyperframe runtime) → window.__hf (engine protocol).
 * Injected after RENDER_MODE_SCRIPT so the engine's frameCapture can find window.__hf.
 *
 * This script *patches* the existing __hf object rather than replacing it, so
 * fields written during page-script execution (e.g. transitions metadata from
 * @hyperframes/shader-transitions) are preserved through to engine query time.
 */
const HF_BRIDGE_SCRIPT = `(function() {
  var __realSetInterval =
    window.__HF_VIRTUAL_TIME__ && typeof window.__HF_VIRTUAL_TIME__.originalSetInterval === "function"
      ? window.__HF_VIRTUAL_TIME__.originalSetInterval
      : window.setInterval.bind(window);
  var __realClearInterval =
    window.__HF_VIRTUAL_TIME__ && typeof window.__HF_VIRTUAL_TIME__.originalClearInterval === "function"
      ? window.__HF_VIRTUAL_TIME__.originalClearInterval
      : window.clearInterval.bind(window);
  function getDeclaredDuration() {
    var root = document.querySelector('[data-composition-id]');
    if (!root) return 0;
    var d = Number(root.getAttribute('data-duration'));
    if (Number.isFinite(d) && d > 0) return d;
    var comps = document.querySelectorAll('[data-composition-src]');
    var maxEnd = 0;
    for (var i = 0; i < comps.length; i++) {
      var start = Number(comps[i].getAttribute('data-start')) || 0;
      var dur = Number(comps[i].getAttribute('data-duration')) || 0;
      if (dur > 0) maxEnd = Math.max(maxEnd, start + dur);
    }
    if (maxEnd > 0) console.warn('[HF Bridge] No root data-duration; derived ' + maxEnd + 's from sub-compositions');
    return maxEnd;
  }
  function seekSameOriginChildFrames(frameWindow, nextTimeMs) {
    var frames;
    try {
      frames = frameWindow.frames;
    } catch (_error) {
      return;
    }
    if (!frames || typeof frames.length !== "number") return;
    for (var i = 0; i < frames.length; i++) {
      var childWindow = null;
      try {
        childWindow = frames[i];
        if (!childWindow || childWindow === frameWindow) continue;
        if (
          childWindow.__HF_VIRTUAL_TIME__ &&
          typeof childWindow.__HF_VIRTUAL_TIME__.seekToTime === "function"
        ) {
          childWindow.__HF_VIRTUAL_TIME__.seekToTime(nextTimeMs);
        }
      } catch (_error) {
        continue;
      }
      seekSameOriginChildFrames(childWindow, nextTimeMs);
    }
  }
  function bridge() {
    var p = window.__player;
    if (!p || typeof p.renderSeek !== "function" || typeof p.getDuration !== "function") {
      return false;
    }
    var hf = window.__hf || {};
    Object.defineProperty(hf, "duration", {
      configurable: true,
      enumerable: true,
      get: function() {
        // While the GSAP tween-batching interceptor (HF_EARLY_STUB) is draining
        // queued tweens via rAF, the real timelines are still empty. Return 0
        // here so pollHfReady in the engine keeps waiting (its condition is
        // __hf.duration > 0), preventing the capture pipeline from seeking
        // empty timelines and producing blank/incorrect frames.
        if (window.__hfTimelinesBuilding) return 0;
        if (!window.__renderReady) return 0;
        var d = p.getDuration();
        return d > 0 ? d : getDeclaredDuration();
      },
    });
    hf.seek = function(t, options) {
      var vtm = window.__HF_VIRTUAL_TIME__;
      if (vtm && typeof vtm.beginSeek === "function") vtm.beginSeek();
      p.renderSeek(t, options);
      var nextTimeMs = (Math.max(0, Number(t) || 0)) * 1000;
      if (vtm && typeof vtm.seekToTime === "function") {
        vtm.seekToTime(nextTimeMs);
      }
      seekSameOriginChildFrames(window, nextTimeMs);
    };
    window.__hf = hf;
    return true;
  }
  if (bridge()) return;
  var iv = __realSetInterval(function() {
    if (bridge()) __realClearInterval(iv);
  }, 50);
})();`;

export interface FileServerOptions {
  projectDir: string;
  compiledDir?: string;
  port?: number;
  /** Scripts injected into <head> of every served HTML file before authored scripts. */
  preHeadScripts?: string[];
  /** Scripts injected into <head> of index.html. Default: verified Hyperframe runtime. */
  headScripts?: string[];
  /** Scripts injected before </body> of index.html. Default: render mode extension. */
  bodyScripts?: string[];
  /** Actual render fps so page-side runtime quantization matches the output container. */
  fps?: Fps;
  captureOverrides?: CaptureOverrides;
  /** Strip embedded runtime scripts from HTML before injection. Default: true. */
  stripEmbeddedRuntime?: boolean;
  /** Serve project symlinks that lead outside projectDir, as local preview does. Default: false. */
  allowOutsideProjectAssets?: boolean;
  includeOutsideScripts?: boolean;
  onMissingFile?: (projectPath: string, destination: string | undefined) => void;
  fileNamesInErrors?: boolean;
}

export interface FileServerHandle {
  url: string;
  port: number;
  close: () => void;
  addPreHeadScript: (script: string) => void;
}

/**
 * Set before the Hyperframes runtime executes so render/probe pages can avoid
 * preview-only initialization work that mutates the live visual timeline.
 * Audio automation is discovered by the producer in an isolated pass and
 * baked before frame capture.
 */
export const RENDER_CAPTURE_MODE_SHIM = "globalThis.__HF_RENDER_CAPTURE_MODE = true;";

/**
 * Close a file server handle, swallowing and logging any error.
 *
 * `FileServerHandle.close` tears down the underlying http.Server, whose
 * `close()` throws `ERR_SERVER_NOT_RUNNING` if the server is already torn down
 * (for example a cancellation path that closed it once already). An unguarded
 * throw inside a cleanup or `finally` block would mask the original render or
 * plan result, so cleanup callers must go through this instead of calling
 * `close()` directly.
 */
export function closeFileServerSafely(
  fileServer: Pick<FileServerHandle, "close">,
  label: string,
  log: ProducerLogger = defaultLogger,
): void {
  try {
    fileServer.close();
  } catch (err) {
    log.warn(`[${label}] file server close failed`, {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

const NO_FILE_AT_NAME = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG"]);

function openRegularFile(filePath: string) {
  let fd: number;
  try {
    // Reject FIFOs with fstat without waiting for a writer to connect.
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if (error instanceof Error && "code" in error && NO_FILE_AT_NAME.has(String(error.code)))
      return null;
    // A failed open of a directory/socket has platform-specific errors.
    // Classifying it here never authorizes a later pathname read.
    if (!statSync(filePath, { throwIfNoEntry: false })?.isFile()) return null;
    throw error;
  }
  let accepted = false;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    accepted = true;
    return { fd, stat, filePath };
  } finally {
    if (!accepted) closeSync(fd);
  }
}

export function createFileServer(options: FileServerOptions): Promise<FileServerHandle> {
  const {
    projectDir,
    compiledDir,
    port = 0,
    stripEmbeddedRuntime = true,
    allowOutsideProjectAssets = false,
    includeOutsideScripts = false,
  } = options;

  // HF_EARLY_STUB must run before *any* page script so libraries that write
  // to window.__hf during page-script execution (e.g. shader-transitions
  // populating __hf.transitions) find it already defined. The full bridge in
  // bodyScripts later upgrades this stub with `seek` / `duration` once the
  // Hyperframe runtime's __player is ready, while preserving any fields
  // already written.
  const preHeadScripts = [
    HF_EARLY_STUB,
    RENDER_CAPTURE_MODE_SHIM,
    ...(options.preHeadScripts ?? []),
  ];
  // Default scripts: Hyperframe runtime in <head>, render mode in </body>
  const headScripts = options.headScripts ?? [getVerifiedHyperframeRuntimeSource()];
  const bodyScripts = options.bodyScripts ?? [
    buildRenderModeScript(options.fps, withCaptureDefaults(options.captureOverrides)),
    HF_BRIDGE_SCRIPT,
  ];

  const app = new Hono();
  app.onError(answerFailedRoute);
  const htmlCache = new Map<string, { key: string; html: string }>();
  const namesFiles = options.fileNamesInErrors !== false;
  const warn = (line: string) => console.warn(`[FileServer] ${terminalText(line)}`);
  const warnLeftOut = (line: string) =>
    warn(namesFiles ? line : "Left a project file out of the render");
  const outsidePolicy = { includeScripts: includeOutsideScripts };
  let listeningPort = -1;

  const warnRefused = (line: string) =>
    warn(
      boundedPageText(
        namesFiles ? line : line.replace(/^Refused .*: /s, "Refused a project file: "),
      ),
    );
  refuseSignInReturns(app, warnRefused);
  answerPageLoadsFromOwnOriginOnly(app, warnRefused);
  app.use(async function loadEachFileOnlyAsItsNamedType(c, next) {
    await next();
    c.res.headers.set("X-Content-Type-Options", "nosniff");
  });
  answerOwnLoopbackHostOnly(app, () => listeningPort);
  app.use(async function refuseServiceWorkerScripts(c, next) {
    const serviceWorker = c.req.header("service-worker");
    if (!serviceWorkerScriptFetch({ serviceWorker, fetchDest: c.req.header("sec-fetch-dest") }))
      return next();
    return c.text("Forbidden", 403);
  });

  app.get("/*", async (c) => {
    let requestPath = c.req.path;
    if (requestPath === "/") requestPath = "/index.html";

    const relativePath = servedPath(requestPath);

    // compiledDir (the build's output) wins over projectDir. A candidate `..` pushes outside its root is
    // rejected: `path.join` does not enforce containment, so `GET /../etc/passwd` would be served.
    // compiledDir stays lexical: it links extracted frame directories in from the work directory.
    const openUnder = (spell: (root: string, file: string) => string | null) => {
      for (const root of compiledDir ? [compiledDir, projectDir] : [projectDir]) {
        const candidate = spell(root, join(root, relativePath));
        if (candidate === null) continue;
        const resolveSymlinks = !allowOutsideProjectAssets && root !== compiledDir;
        if (!isPathInside(candidate, root, { resolveSymlinks })) continue;
        if (isPrivateFileUnder(root, candidate, isStudioPrivatePath)) continue;
        const checksLinks = allowOutsideProjectAssets && root !== compiledDir;
        if (checksLinks && refusesOutsideLink(root, candidate, warnLeftOut, outsidePolicy))
          continue;
        const opened = openRegularFile(candidate);
        if (opened) return opened;
      }
      return null;
    };
    // The second pass opens only a name the disk spells in another form: the first already tried this one.
    const otherForm = (root: string, exact: string) => {
      const found = existingInAnyUnicodeForm(root, exact);
      return found === exact ? null : found;
    };
    const file = openUnder((_root, exact) => exact) ?? openUnder(otherForm);

    if (!file) {
      const font = await referencedFontResponse(projectDir, new URL(c.req.url), c.req.raw.method);
      if (font) return font;
      options.onMissingFile?.(relativePath.replace(/^\/+/, ""), c.req.header("sec-fetch-dest"));
      if (!/favicon\.ico$/i.test(requestPath)) {
        const shown = namesFiles ? requestPath : "a project file";
        console.warn(`[FileServer] 404 Not Found: ${terminalText(boundedPageText(shown))}`);
      }
      return c.text("Not found", 404);
    }

    const { fd, stat, filePath } = file;
    let streamOwnsFd = false;
    try {
      const ext = extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || "application/octet-stream";

      if (ext === ".html") {
        const isIndex = relativePath === "index.html";
        const cacheKey = `${stat.mtimeMs}:${stat.size}:${preHeadScripts.length}:${isIndex ? 1 : 0}`;
        const cached = htmlCache.get(filePath);
        if (cached?.key === cacheKey) {
          return c.text(cached.html, 200, { "Content-Type": contentType });
        }
        const rawHtml = await readFileAsync(fd, "utf-8");
        let html = rawHtml;
        if (preHeadScripts.length > 0) {
          html = injectScriptsAtHeadStart(html, preHeadScripts);
        }
        html = isIndex
          ? injectScriptsIntoHtml(html, headScripts, bodyScripts, stripEmbeddedRuntime)
          : html;
        html = markForAnotherSite(html);
        if (htmlCache.size >= 32) {
          const oldest = htmlCache.keys().next().value;
          if (oldest !== undefined) htmlCache.delete(oldest);
        }
        htmlCache.set(filePath, { key: cacheKey, html });
        return c.text(html, 200, { "Content-Type": contentType });
      }

      if (ext === ".png") {
        const rawPng = await readFileAsync(fd);
        const body = stripSdrPngColourTags(rawPng) ?? rawPng;
        const pngRange = parseRangeHeader(c.req.header("range"), body.length, contentType);
        if (pngRange.kind === "unsatisfiable") {
          return new Response(null, {
            status: 416,
            headers: {
              "Content-Type": contentType,
              "Content-Range": `bytes */${body.length}`,
              "Accept-Ranges": "bytes",
            },
          });
        }
        const slice =
          pngRange.kind === "satisfiable" ? body.subarray(pngRange.start, pngRange.end + 1) : body;
        const headers: Record<string, string> = {
          "Content-Type": contentType,
          "Content-Length": String(slice.length),
          "Accept-Ranges": "bytes",
          ...(pngRange.kind === "satisfiable"
            ? { "Content-Range": `bytes ${pngRange.start}-${pngRange.end}/${body.length}` }
            : {}),
        };
        const view = new Uint8Array(
          slice.buffer as ArrayBuffer,
          slice.byteOffset,
          slice.byteLength,
        );
        return new Response(c.req.method === "HEAD" ? null : view, {
          status: pngRange.kind === "satisfiable" ? 206 : 200,
          headers,
        });
      }

      // Stream binary file content rather than buffering it with readFileSync.
      // On video-heavy compositions Chrome requests several 32MB video files
      // back-to-back through this server; each readFileSync(32MB) blocked the
      // Node event loop long enough to wedge concurrent /health responses (see
      // renderOrchestrator.ts:1277-1306 documenting the same regression class).
      // createReadStream() pipes bounded chunks asynchronously, so the event
      // loop stays responsive even when several large assets are in flight
      // simultaneously. Chrome reassembles the chunks transparently.
      //
      // We also honor `Range:` requests (RFC 7233) so Chrome's <video> element
      // can seek into and partial-load large media without re-pulling the whole
      // file. `Accept-Ranges: bytes` is advertised on every response (including
      // full-body 200s) so the client knows ranges are supported.
      const totalSize = stat.size;
      const rangeHeader = c.req.header("range");
      const rangeRequest = parseRangeHeader(rangeHeader, totalSize, contentType);

      if (rangeRequest.kind === "unsatisfiable") {
        // 416 Range Not Satisfiable. RFC 7233 §4.4 mandates `Content-Range`
        // carry the total length as `bytes */<size>` so clients know how to
        // re-issue a valid range.
        return new Response(null, {
          status: 416,
          headers: {
            "Content-Type": contentType,
            "Content-Range": `bytes */${totalSize}`,
            "Accept-Ranges": "bytes",
          },
        });
      }

      const range = rangeRequest.kind === "satisfiable" ? rangeRequest : null;
      const responseOptions = {
        status: range ? 206 : 200,
        headers: {
          "Content-Type": contentType,
          "Content-Length": String(range ? range.end - range.start + 1 : totalSize),
          "Accept-Ranges": "bytes",
          ...(range ? { "Content-Range": `bytes ${range.start}-${range.end}/${totalSize}` } : {}),
        },
      };
      // HEAD has no body consumer to take ownership of a stream's descriptor.
      if (c.req.method === "HEAD") return new Response(null, responseOptions);
      const stream = createReadStream(filePath, {
        fd,
        autoClose: true,
        start: range?.start ?? 0,
        ...(range ? { end: range.end } : {}),
      });
      streamOwnsFd = true;
      try {
        return new Response(responseBody(stream), responseOptions);
      } catch (error) {
        stream.destroy();
        throw error;
      }
    } finally {
      // Streams close on completion, error or cancellation. HTML/416/errors
      // before stream creation remain owned by this request.
      if (!streamOwnsFd) closeSync(fd);
    }
  });

  return new Promise((resolve, reject) => {
    // Track open connections so we can force-destroy them on close.
    // Without this, server.close() waits for keep-alive connections to
    // drain, holding the Node.js event loop open indefinitely.
    const connections = new Set<IncomingMessage["socket"]>();

    // @hono/node-server serve() returns the http.Server directly.
    // Register the connection tracker before the listen callback fires
    // to avoid missing early connections.
    // Bind loopback only (SECURITY F-001, matching the studio/preview servers
    // in cli/server/portUtils.ts): this is an internal capture transport for
    // the co-located headless Chrome (the URL above is already localhost), so
    // it must not listen on 0.0.0.0 where an IDE's port auto-forward surfaces
    // it as a transient, breakage-prone "preview".
    const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info) => {
      // An OS-picked port (0) must be one Chromium will load from; a caller-chosen one is theirs.
      const bound =
        port === 0 ? settleOnBrowserSafePort(server, "127.0.0.1") : Promise.resolve(info.port);
      bound.then((boundPort) => {
        listeningPort = boundPort;
        resolve({
          url: `http://localhost:${boundPort}`,
          port: boundPort,
          addPreHeadScript: (script: string) => {
            preHeadScripts.push(script);
          },
          close: () => {
            for (const socket of connections) socket.destroy();
            connections.clear();
            server.close();
          },
        });
      }, reject);
    });

    server.on("connection", (socket: IncomingMessage["socket"]) => {
      connections.add(socket);
      socket.on("close", () => connections.delete(socket));
    });
    server.on("error", reject);
  });
}

export { HF_BRIDGE_SCRIPT, HF_EARLY_STUB, VIRTUAL_TIME_SHIM };
