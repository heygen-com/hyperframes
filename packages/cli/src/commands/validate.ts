import { launchManagedBrowser, resolveManagedGpuMode } from "../browser/launch.js";
import { launchWithPageNetwork } from "../browser/pageNetwork.js";
// The media-metadata wait exists twice on purpose: once Node-side and once
// inside a page.evaluate() body, which is serialized into the browser and
// cannot import the Node helper. Line-level markers don't survive the clone
// window drifting as the file is edited, hence the file-level suppression.
// fallow-ignore-file code-duplication
import { failCommand, setCommandExitCode } from "../utils/commandResult.js";
import { defineCommand } from "../utils/defineCommand.js";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveProject, type ProjectDir } from "../utils/project.js";
import { normalizeErrorMessage, splitStepsWrittenByCli } from "../utils/errorMessage.js";
import type { ProjectLintResult } from "../utils/lintProject.js";
import { resolveCompositionViewportFromHtml } from "../utils/compositionViewport.js";
import {
  resolveNaturalMediaTimelineDuration,
  terminalText,
  terminalTextDeep,
} from "@hyperframes/core";
import { c } from "../ui/colors.js";
import { decodeWellFormedEscapes } from "@hyperframes/studio-server";
import { printDeprecationNotice, withMeta } from "../utils/updateCheck.js";
import { pageNavigationTimeoutMs } from "../utils/renderArgs.js";
import {
  installPageFunctionGuard,
  resolveCliChromeGpuMode,
  seekCompositionTimeline,
  waitForRuntimeReady,
} from "../capture/captureCompositionFrame.js";
import { failureMessage, jsonFailure } from "../utils/jsonError.js";
import { framePixels } from "../utils/framePixels.js";
import type { Example } from "./_examples.js";
import { measureContrast, parseContrastCandidate } from "./contrast-measure.js";
import { contrastFailureHeld } from "../utils/contrastSeverity.js";
import { findingElementKey } from "../utils/checkFindings.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

interface ConsoleEntry {
  level: "error" | "warning";
  text: string;
  url?: string;
  line?: number;
}

interface ContrastEntry {
  time: number;
  selector: string;
  sourceFile: string;
  text: string;
  ratio: number;
  wcagAA: boolean;
  large: boolean;
  fg: string;
  bg: string;
}

const CONTRAST_SAMPLES = 5;
const SEEK_SETTLE_MS = 150;
const PREFERRED_SEEK_TARGET_WAIT_MS = 500;
// Media files a proxy swap can abandon mid-fetch; an aborted non-image request for one is not a load failure.
const MEDIA_EXTENSIONS =
  /\.(3gp|aac|aif|aiff|avi|flac|flv|m2ts|m4a|m4v|mkv|mov|mp3|mp4|mpeg|mpg|mts|mxf|oga|ogg|ogv|opus|wav|weba|webm|wma|wmv)$/i;
// Turn Puppeteer's opaque "Navigation timeout of Nms exceeded" into an
// actionable message: the usual cause is a slow blocking CDN <script>. Returns a
// replacement Error for a navigation timeout, or null for any other error.
export function navigationTimeoutHint(err: unknown, navTimeoutMs: number): Error | null {
  const msg = err instanceof Error ? err.message : String(err);
  if (!/navigation timeout/i.test(msg)) return null;
  return new Error(
    `Page navigation timed out after ${navTimeoutMs}ms. A blocking external <script> ` +
      `(e.g. GSAP loaded from a CDN) can delay page load past this budget, which render ` +
      `shares. Vendor the script locally (recommended for deterministic renders), or ` +
      `re-run with a longer --timeout or PRODUCER_PAGE_NAVIGATION_TIMEOUT_MS.`,
  );
}

export function shouldIgnoreRequestFailure(
  url: string,
  errorText: string | undefined,
  resourceType?: string,
): boolean {
  if (errorText === "net::ERR_ABORTED" && isOptionalCaptionOverridesRequest(url)) return true;
  if (errorText !== "net::ERR_ABORTED") return false;
  if (resourceType === "media") return true;
  if (resourceType === "image") return false;
  try {
    return MEDIA_EXTENSIONS.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

export function projectPathOfUrl(url: string): string {
  return decodeWellFormedEscapes(new URL(url).pathname).replace(/^\//, "");
}

export function shouldIgnoreHttpError(url: string, status: number): boolean {
  return status === 404 && isOptionalCaptionOverridesRequest(url);
}

function isOptionalCaptionOverridesRequest(url: string): boolean {
  try {
    return new URL(url).pathname === "/caption-overrides.json";
  } catch {
    return false;
  }
}

async function getCompositionDuration(page: import("puppeteer-core").Page): Promise<number> {
  return page.evaluate(() => {
    if (window.__hf?.duration && window.__hf.duration > 0) return window.__hf.duration;
    const root = document.querySelector("[data-composition-id][data-duration]");
    return root ? parseFloat(root.getAttribute("data-duration") ?? "0") : 0;
  });
}

/**
 * Race a media element's `loadedmetadata`/`error` event against a deadline,
 * whichever comes first. Already-ready elements resolve immediately.
 *
 * This is the same wiring as the inline copy inside `auditClipDurations`'s
 * `page.evaluate()` below — duplicated, not imported, because Puppeteer
 * serializes that closure's source and re-runs it in an isolated browser
 * realm with no access to this module's scope. Kept here (duck-typed on
 * `EventTarget`-shaped objects, not `HTMLMediaElement`) so the actual
 * race/cleanup logic has a real, deterministic unit test — Node's built-in
 * `EventTarget` satisfies the same shape without a browser or DOM library.
 * If you change one copy, change both.
 */
export function raceMediaReady(
  el: EventTarget & { duration: number },
  deadlineMs: number,
): Promise<void> {
  if (Number.isFinite(el.duration) && el.duration > 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onReady = () => {
      el.removeEventListener("loadedmetadata", onReady);
      el.removeEventListener("error", onReady);
      clearTimeout(timer);
      resolve();
    };
    el.addEventListener("loadedmetadata", onReady, { once: true });
    el.addEventListener("error", onReady, { once: true });
    const timer = setTimeout(onReady, Math.max(0, deadlineMs - Date.now()));
  });
}

function unmeasuredClipWarnings(unreadable: string[], unloadable: string[]): ConsoleEntry[] {
  const warnings: ConsoleEntry[] = [];
  if (unreadable.length > 0) {
    warnings.push({
      level: "warning",
      text:
        `Could not read the duration of ${unreadable.length} media element(s) within the ` +
        `validate timeout (${unreadable.join(", ")}); their slot vs. source fit was not checked. ` +
        `Re-run with a longer --timeout if the source is slow to load.`,
    });
  }
  if (unloadable.length > 0) {
    warnings.push({
      level: "warning",
      text:
        `${unloadable.length} media element(s) failed to load (${unloadable.join(", ")}), so ` +
        `their slot vs. source fit was not checked. A longer --timeout will not help: check ` +
        `that the source exists and plays in Chrome.`,
    });
  }
  return warnings;
}

/**
 * Flag `<audio>` clips whose source is meaningfully shorter than their
 * `data-duration` slot (the slot gets silently shortened in renders). Videos
 * intentionally hold their final frame through an explicit longer slot. Runs in
 * the live page to read each element's intrinsic `.duration`, which static lint
 * can't see.
 */
export async function auditClipDurations(
  page: Pick<import("puppeteer-core").Page, "evaluate">,
  analyzeClipMediaFit: typeof import("@hyperframes/engine").analyzeClipMediaFit,
  extraWaitMs: number,
): Promise<ConsoleEntry[]> {
  // fallow-ignore-next-line complexity
  const clips = await page.evaluate(async (maxWaitMs: number) => {
    const nodes = Array.from(
      document.querySelectorAll("audio[data-duration]"),
    ) as HTMLMediaElement[];

    // The caller's page-settle sleep is a flat, unconditional wait shared with
    // other audits — it isn't aware of how long any given media element takes
    // to load metadata. A slow-loading audio file (large narration WAV, remote
    // source) can still be mid-fetch when that sleep elapses, which read as
    // el.duration === NaN and was misreported as "could not read the duration"
    // even though the render pipeline (which properly awaits media readiness)
    // handles the same file fine. Give still-loading elements one more real
    // chance via loadedmetadata before giving up, instead of a single fixed-time
    // snapshot. Elements that already have a duration resolve immediately, so
    // this adds no latency in the common case.
    const deadline = Date.now() + maxWaitMs;
    const reads = new Map<HTMLMediaElement, HTMLMediaElement>();
    await Promise.all(
      nodes.map((el) => {
        if (Number.isFinite(el.duration) && el.duration > 0) return Promise.resolve();
        const probe = new Audio();
        probe.preload = "metadata";
        probe.src = el.currentSrc || el.src || el.querySelector("source")?.src || "";
        reads.set(el, probe);
        return new Promise<void>((resolve) => {
          const cleanup = () => {
            for (const target of [el, probe]) {
              target.removeEventListener("loadedmetadata", onReady);
              target.removeEventListener("error", onReady);
            }
            clearTimeout(timer);
          };
          const onReady = () => {
            cleanup();
            resolve();
          };
          for (const target of [el, probe]) {
            target.addEventListener("loadedmetadata", onReady, { once: true });
            target.addEventListener("error", onReady, { once: true });
          }
          const timer = setTimeout(onReady, Math.max(0, deadline - Date.now()));
        });
      }),
    );

    const rows: Array<{
      id: string;
      kind: string;
      slot: number;
      attributes: Record<string, string | null>;
      duration: number;
      loop: boolean;
      failed: boolean;
    }> = [];
    for (const el of nodes) {
      const slot = parseFloat(el.getAttribute("data-duration") ?? "");
      if (!(slot > 0)) continue;
      rows.push({
        id: el.id || el.getAttribute("src") || `(${el.tagName.toLowerCase()})`,
        kind: el.tagName === "AUDIO" ? "Audio" : "Video",
        slot,
        attributes: {
          "data-media-start": el.getAttribute("data-media-start"),
          "data-playback-start": el.getAttribute("data-playback-start"),
          "data-playback-rate": el.getAttribute("data-playback-rate"),
          "data-automation": el.getAttribute("data-automation"),
        },
        duration: Number.isFinite(el.duration)
          ? el.duration
          : (reads.get(el)?.duration ?? Number.NaN),
        loop: el.loop || el.getAttribute("data-loop") === "true",
        failed: Boolean(el.error ?? reads.get(el)?.error),
      });
    }
    return rows;
  }, extraWaitMs);

  const warnings: ConsoleEntry[] = [];
  const unreadable: string[] = [];
  const unloadable: string[] = [];
  for (const clip of clips) {
    if (!Number.isFinite(clip.duration) || clip.duration <= 0) {
      // Metadata never loaded (e.g. slow remote source) — record so the gap in
      // coverage isn't silent, rather than dropping it.
      (clip.failed ? unloadable : unreadable).push(clip.id);
      continue;
    }
    const mediaSeconds = resolveNaturalMediaTimelineDuration(
      { getAttribute: (name) => clip.attributes[name] ?? null },
      clip.duration,
    );
    if (mediaSeconds === null) continue;
    const fit = analyzeClipMediaFit({ slotSeconds: clip.slot, mediaSeconds, loop: clip.loop });
    if (!fit) continue;
    warnings.push({
      level: "warning",
      text:
        `${clip.kind} "${clip.id}" is ${mediaSeconds.toFixed(2)}s but its slot (data-duration) ` +
        `is ${clip.slot.toFixed(2)}s — the slot is shortened to the media length when rendered. ` +
        `Set data-duration to ~${mediaSeconds.toFixed(2)}s if that isn't intended.`,
    });
  }
  warnings.push(...unmeasuredClipWarnings(unreadable, unloadable));
  return warnings;
}

export async function runContrastAudit(
  page: import("puppeteer-core").Page,
): Promise<ContrastEntry[]> {
  const duration = await getCompositionDuration(page);
  if (duration <= 0) return [];

  await page.addScriptTag({ content: loadContrastAuditScript() });

  const results: ContrastEntry[] = [];
  for (let i = 0; i < CONTRAST_SAMPLES; i++) {
    const t = +(((i + 0.5) / CONTRAST_SAMPLES) * duration).toFixed(3);
    await seekCompositionTimeline(page, t, {
      fallbackToBridgeAndTimelines: true,
      waitForPreferredSeekTargetMs: PREFERRED_SEEK_TARGET_WAIT_MS,
      animationFrameSettle: "none",
      settleMs: SEEK_SETTLE_MS,
    });

    try {
      // First inside the try: if it throws partway through hiding text, the finally still restores it.
      const prepared = await page.evaluate(() => {
        const prepare = Reflect.get(window, "__contrastAuditPrepare");
        const values: unknown =
          typeof prepare === "function" ? Reflect.apply(prepare, window, []) : [];
        const restores: unknown = Reflect.get(window, "__contrastAuditRestores");
        return (Array.isArray(values) ? values : []).map((value: unknown, index: number) => {
          const restore: unknown = Array.isArray(restores) ? restores[index] : null;
          const el = typeof restore === "object" && restore ? Reflect.get(restore, "el") : null;
          const source =
            el instanceof Element
              ? el.closest("[data-composition-file]")?.getAttribute("data-composition-file")
              : null;
          return { value, sourceFile: source || "index.html" };
        });
      });
      const candidates = prepared.flatMap(({ value, sourceFile }) => {
        const candidate = parseContrastCandidate(value);
        return candidate ? [{ candidate, sourceFile }] : [];
      });
      const screenshot = await page.screenshot({
        encoding: "base64",
        type: "png",
        omitBackground: true,
      });
      const pixels = framePixels(screenshot);
      for (const { candidate, sourceFile } of candidates) {
        const measured = measureContrast(candidate, pixels);
        const { selector, text } = candidate;
        if (measured) results.push({ time: t, selector, sourceFile, text, ...measured });
      }
    } finally {
      await page.evaluate(() => {
        const restore = Reflect.get(window, "__contrastAuditRestoreIfPending");
        if (typeof restore === "function") Reflect.apply(restore, window, []);
      });
    }
  }

  return results;
}

function loadContrastAuditScript(): string {
  const candidates = [
    join(__dirname, "contrast-audit.browser.js"),
    join(__dirname, "commands", "contrast-audit.browser.js"),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return readFileSync(candidate, "utf-8");
  }

  throw new Error("Missing contrast audit browser script");
}

/**
 * Pull the `missing_or_empty_sub_composition` lint findings out of a
 * `lintProject` result and shape them as `ConsoleEntry`s. Extracted as a
 * pure function so it's testable without a headless browser or a real
 * project directory — see validate.test.ts.
 */
export function extractCompositionErrorsFromLint(
  lintResult: Pick<ProjectLintResult, "results">,
): ConsoleEntry[] {
  return lintResult.results
    .flatMap((r) => r.result.findings)
    .filter((f) => f.code === "missing_or_empty_sub_composition" && f.severity === "error")
    .map((f) => ({ level: "error" as const, text: f.message }));
}

// Match the render pipeline: localize remote <img>/<video>/<audio>/@font-face
// into a temp dir (served as an extra asset root) so validate resolves them
// same-origin and doesn't false-fail on cross-origin (crossorigin/CORS) fetches
// the real render never makes. Best-effort: no-op on any failure.
async function localizeRemoteAssets(
  html: string,
): Promise<{ html: string; assetRoots: string[]; cleanup: () => void }> {
  let dir: string | undefined;
  try {
    const { loadProducer } = await import("../utils/producer.js");
    const { localizeRemoteMediaSources, localizeRemoteImageSources, localizeRemoteFontFaces } =
      await loadProducer();
    dir = mkdtempSync(join(tmpdir(), "hf-validate-assets-"));
    const assetDir = dir;
    const media = await localizeRemoteMediaSources(html, assetDir);
    const images = await localizeRemoteImageSources(media.html, assetDir);
    const fonts = await localizeRemoteFontFaces(images.html, assetDir);
    const count =
      media.remoteMediaAssets.size + images.remoteMediaAssets.size + fonts.remoteMediaAssets.size;
    return {
      html: fonts.html,
      assetRoots: count > 0 ? [assetDir] : [],
      cleanup: () => rmSync(assetDir, { recursive: true, force: true }),
    };
  } catch {
    // Best-effort: drop any partial temp dir before falling back to remote URLs.
    if (dir) rmSync(dir, { recursive: true, force: true });
    return { html, assetRoots: [], cleanup: () => {} };
  }
}

async function validateInBrowser(
  project: ProjectDir,
  opts: { timeout?: number; contrast?: boolean },
): Promise<{ errors: ConsoleEntry[]; warnings: ConsoleEntry[]; contrast?: ContrastEntry[] }> {
  const projectDir = project.dir;
  const { bundleToSingleHtml } = await import("@hyperframes/core/compiler");
  const { ensureBrowser } = await import("../browser/manager.js");
  const { serveStaticProjectHtml } = await import("../utils/staticProjectServer.js");
  const { lintProject } = await import("../utils/lintProject.js");

  // Fail fast on missing/empty/unparsable data-composition-src references
  // before spending time bundling and launching a browser. The bundler
  // (bundleToSingleHtml → inlineSubCompositions) is intentionally tolerant of
  // these — it skips the broken scene and keeps going, silently, with only a
  // console.warn — so validate would otherwise report "No console errors"
  // for a project that renders a materially broken video. Surface it as a
  // real validate failure instead.
  const lintResult = await lintProject(projectDir);
  const compositionErrors = extractCompositionErrorsFromLint(lintResult);

  // `bundleToSingleHtml` now inlines the runtime IIFE by default, so the
  // previous post-bundle regex substitution (which matched `src="..."` on the
  // runtime tag) is no longer needed — there's no `src` attribute to match.
  const html = await bundleToSingleHtml(projectDir);

  const localized = await localizeRemoteAssets(html);
  const server = await serveStaticProjectHtml(
    projectDir,
    localized.html,
    undefined,
    localized.assetRoots,
  ).catch((err) => {
    // Server never started — the finally below won't run, so clean up here.
    localized.cleanup();
    throw err;
  });

  const errors: ConsoleEntry[] = [...compositionErrors];
  const warnings: ConsoleEntry[] = [];
  let contrast: ContrastEntry[] | undefined;
  const viewport = resolveCompositionViewportFromHtml(html);

  try {
    const browser = await ensureBrowser();
    const puppeteer = await import("puppeteer-core");
    const { buildChromeArgs, analyzeClipMediaFit } = await import("@hyperframes/engine");
    const requestedGpuMode = resolveCliChromeGpuMode();
    const { assertWebGpuAdapterAvailable, compositionRequiresWebGpu, resolveLocalWebGpu } =
      await import("../browser/gpuPolicy.js");
    const resolvedGpuMode = await resolveManagedGpuMode(requestedGpuMode, browser.executablePath);
    const requiresWebGpu = compositionRequiresWebGpu(html);
    const { gpuConfig, softwareWebGpu } = resolveLocalWebGpu(resolvedGpuMode, requiresWebGpu);
    const chromeBrowser = await launchWithPageNetwork(server.url, (network) =>
      launchManagedBrowser(puppeteer.default, {
        headless: true,
        executablePath: browser.executablePath,
        userDataDir: network.userDataDir,
        args: [
          ...buildChromeArgs({ ...viewport, captureMode: "screenshot", requiresWebGpu }, gpuConfig),
          ...network.args,
        ],
      }),
    );

    try {
      const page = await chromeBrowser.newPage();
      await installPageFunctionGuard(page);
      await page.setViewport(viewport);

      page.on("console", (msg) => {
        const type = msg.type();
        const loc = msg.location();
        const text = msg.text();
        if (type === "error") {
          if (text.startsWith("Failed to load resource")) return;
          errors.push({ level: "error", text, url: loc.url, line: loc.lineNumber });
        } else if (type === "warn") {
          warnings.push({ level: "warning", text, url: loc.url, line: loc.lineNumber });
        }
      });

      page.on("pageerror", (err) => {
        const text = normalizeErrorMessage(err);
        // CDN scripts (e.g. GSAP from jsdelivr) returning HTML error pages
        // instead of JS produce "Unexpected token '<'" SyntaxErrors. These
        // are network failures, not composition authoring errors.
        if (text.includes("Unexpected token '<'") || text.includes("Unexpected token '&lt;'"))
          return;
        errors.push({ level: "error", text });
      });

      page.on("requestfailed", (req) => {
        const url = req.url();
        if (url.includes("favicon") || url.startsWith("data:")) return;
        const failureText = req.failure()?.errorText;
        if (shouldIgnoreRequestFailure(url, failureText, req.resourceType())) return;
        const path = projectPathOfUrl(url);
        errors.push({
          level: "error",
          text: `Failed to load ${path}: ${failureText ?? "net::ERR_FAILED"}`,
          url,
        });
      });

      page.on("response", (res) => {
        if (res.status() >= 400) {
          const url = res.url();
          if (url.includes("favicon")) return;
          if (shouldIgnoreHttpError(url, res.status())) return;
          const path = projectPathOfUrl(url);
          errors.push({ level: "error", text: `${res.status()} loading ${path}`, url });
        }
      });

      const navTimeoutMs = pageNavigationTimeoutMs(opts.timeout);
      try {
        await page.goto(server.url, { waitUntil: "domcontentloaded", timeout: navTimeoutMs });
      } catch (err) {
        const hinted = navigationTimeoutHint(err, navTimeoutMs);
        if (hinted) throw hinted;
        throw err;
      }
      await assertWebGpuAdapterAvailable(page, requiresWebGpu, softwareWebGpu);
      await waitForRuntimeReady(page, opts.timeout ?? 3000);
      await new Promise((r) => setTimeout(r, opts.timeout ?? 3000));

      for (const w of await auditClipDurations(page, analyzeClipMediaFit, opts.timeout ?? 3000)) {
        warnings.push(w);
      }

      if (opts.contrast) {
        contrast = await runContrastAudit(page);
      }
    } finally {
      await chromeBrowser.close().catch(() => {});
    }
  } finally {
    await server.close();
    localized.cleanup();
  }

  return { errors, warnings, contrast };
}

/** A contrast failure graded the way `check` grades it: held across samples is an error, one moment is a warning. */
type GradedContrastEntry = ContrastEntry & { severity: "error" | "warning" };

export function gradeContrastFailures(contrast: readonly ContrastEntry[]): GradedContrastEntry[] {
  const held = contrastFailureHeld(contrast, findingElementKey);
  return contrast
    .filter((entry) => !entry.wcagAA)
    .map((entry) => ({ ...entry, severity: held(entry) ? "error" : "warning" }));
}

function printContrastFailures(failures: GradedContrastEntry[]) {
  for (const severity of ["error", "warning"] as const) {
    const shown = failures.filter((failure) => failure.severity === severity);
    if (shown.length === 0) continue;
    const paint = severity === "error" ? c.error : c.warn;
    console.log();
    console.log(
      `  ${paint(severity === "error" ? "✗" : "⚠")} WCAG AA contrast ${severity}s (${shown.length}):`,
    );
    for (const cf of shown) {
      const threshold = cf.large ? "3" : "4.5";
      console.log(
        `    ${paint("·")} ${terminalText(cf.selector)} ${c.dim(`"${terminalText(cf.text)}"`)} — ${paint(cf.ratio + ":1")} ${c.dim(`(need ${threshold}:1, t=${cf.time}s)`)}`,
      );
    }
  }
}

const contrastErrorCount = (failures: readonly GradedContrastEntry[]) =>
  failures.filter((failure) => failure.severity === "error").length;

function emitJsonReport(
  errors: ConsoleEntry[],
  warnings: ConsoleEntry[],
  contrast: ContrastEntry[] | undefined,
  contrastFailures: GradedContrastEntry[],
): void {
  const contrastErrors = contrastErrorCount(contrastFailures);
  console.log(
    JSON.stringify(
      withMeta(
        {
          ok: errors.length === 0 && contrastErrors === 0,
          errors,
          warnings,
          contrast,
          contrastFailures: contrastFailures.length,
          contrastErrors,
          contrastWarnings: contrastFailures.length - contrastErrors,
        },
        { deprecated: true },
      ),
      null,
      2,
    ),
  );
}

function formatConsoleEntry(prefix: string, e: ConsoleEntry): string {
  return `  ${prefix} ${e.text}${e.line ? c.dim(` (line ${e.line})`) : ""}`;
}

function formatTotals(
  errors: ConsoleEntry[],
  warnings: ConsoleEntry[],
  contrastFailures: GradedContrastEntry[],
): string {
  const parts = [`${errors.length} error(s)`, `${warnings.length} warning(s)`];
  const contrastErrors = contrastErrorCount(contrastFailures);
  const contrastWarnings = contrastFailures.length - contrastErrors;
  if (contrastErrors > 0) parts.push(`${contrastErrors} contrast error(s)`);
  if (contrastWarnings > 0) parts.push(`${contrastWarnings} contrast warning(s)`);
  return parts.join(", ");
}

function emitTextReport(
  errors: ConsoleEntry[],
  warnings: ConsoleEntry[],
  contrastFailures: GradedContrastEntry[],
  contrastPassed: ContrastEntry[],
): void {
  const hasIssues = errors.length > 0 || warnings.length > 0 || contrastFailures.length > 0;
  if (!hasIssues) {
    const suffix =
      contrastPassed.length > 0 ? ` · ${contrastPassed.length} text elements pass WCAG AA` : "";
    console.log(`${c.success("◇")}  No console errors${suffix}`);
    return;
  }

  console.log();
  for (const e of errors) console.log(formatConsoleEntry(c.error("✗"), e));
  for (const w of warnings) console.log(formatConsoleEntry(c.warn("⚠"), w));
  if (contrastFailures.length > 0) printContrastFailures(contrastFailures);

  console.log();
  console.log(`${c.accent("◇")}  ${formatTotals(errors, warnings, contrastFailures)}`);
}

export function emitFailureReport(message: string, asJson: boolean): void {
  if (asJson) {
    console.log(
      JSON.stringify(
        withMeta(
          { ...jsonFailure("runtime_error", message), errors: [], warnings: [] },
          { deprecated: true },
        ),
        null,
        2,
      ),
    );
    return;
  }
  const { summary, stepsWrittenByCli } = splitStepsWrittenByCli(message);
  console.error(`${c.error("✗")} ${terminalText(summary)}`);
  if (stepsWrittenByCli) console.error(`\n${stepsWrittenByCli}\n`);
}

export const examples: Example[] = [
  ["The same check, and lint and layout with it (replaces validate)", "hyperframes check"],
  ["Validate the current project", "hyperframes validate"],
  ["Validate a specific project", "hyperframes validate ./my-project"],
  ["Output as JSON", "hyperframes validate --json"],
  ["Wait longer for scripts and media to settle", "hyperframes validate --timeout 5000"],
];

export default defineCommand({
  meta: {
    name: "validate",
    description:
      "Load a composition in headless Chrome and report console errors (deprecated, use check)",
  },
  args: {
    dir: { type: "positional", description: "Project directory", required: false },
    json: { type: "boolean", description: "Output as JSON", default: false },
    contrast: {
      type: "boolean",
      description:
        "WCAG contrast audit (enabled by default). Text failing at two or more samples exits 1, as in check; --no-contrast skips it",
      default: true,
    },
    timeout: {
      type: "string",
      description:
        "Ms to wait for scripts to settle and media to load. Also raises the " +
        "page-navigation budget above its 10s floor when a slow external <script> needs longer.",
      default: "3000",
    },
  },
  async run({ args }) {
    printDeprecationNotice("validate");
    const project = resolveProject(args.dir);
    const timeout = parseInt(args.timeout as string, 10) || 3000;
    const useContrast = args.contrast ?? true;
    const asJson = Boolean(args.json);

    if (!asJson) {
      console.log(
        `${c.accent("◆")}  Validating ${c.accent(terminalText(project.name))} in headless Chrome`,
      );
    }

    try {
      const result = await validateInBrowser(project, { timeout, contrast: useContrast });
      const exitCode = printValidationResult(result, asJson);
      setCommandExitCode(exitCode);
      return;
    } catch (err: unknown) {
      const message = failureMessage(err);
      emitFailureReport(message, asJson);
      failCommand();
    }
  },
});

export function printValidationResult(
  result: { errors: ConsoleEntry[]; warnings: ConsoleEntry[]; contrast?: ContrastEntry[] },
  asJson: boolean,
): number {
  const { errors, warnings, contrast } = result;
  const contrastFailures = gradeContrastFailures(contrast ?? []);
  const contrastPassed = (contrast ?? []).filter((e) => e.wcagAA);

  if (asJson) {
    emitJsonReport(errors, warnings, contrast, contrastFailures);
  } else {
    const shown = terminalTextDeep({ errors, warnings, contrastFailures, contrastPassed });
    emitTextReport(shown.errors, shown.warnings, shown.contrastFailures, shown.contrastPassed);
  }
  return errors.length > 0 || contrastErrorCount(contrastFailures) > 0 ? 1 : 0;
}
