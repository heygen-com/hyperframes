import { responseBody } from "@hyperframes/core/failed-response";
import { terminalFailure, terminalText } from "@hyperframes/core/terminal-text";
import { referencedFontResponse } from "@hyperframes/share/referencedFont.mjs";
import type { Context, Hono } from "hono";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { readFile, stat as statFile } from "node:fs/promises";
import { stripSdrPngColourTags } from "@hyperframes/core/compiler/png-colour-tags";
import { constants } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import {
  AFTER_FONTS_SCRIPT_TYPE,
  dropAuthoredCompositionFiles,
  INLINED_FILE_ATTR,
  RUNTIME_BOOTSTRAP_ATTR,
  insertBeforeCloseTag,
  type BundleOptions,
} from "@hyperframes/core/compiler";
import {
  CAPTURE_STILLS,
  EXTENSION_URL,
  STACK_FRAME,
  STUDIO_PREVIEW_CAPTURE_MODE,
  STUDIO_PREVIEW_MARK_META,
  STUDIO_PREVIEW_ERROR_KINDS,
  STUDIO_PREVIEW_ERRORS,
  STUDIO_PREVIEW_ERROR_MESSAGE,
  PREVIEW_FOR_ANOTHER_SITE_META,
} from "@hyperframes/core/studio-preview-mark";
import {
  PREVIEW_PROXY_BOX_PARAM,
  PREVIEW_PROXY_ERROR_HEADER,
  PREVIEW_PROXY_LIGHT_PARAM,
  PREVIEW_PROXY_PRIORITY_HEADER,
  PREVIEW_PROXY_PROGRESS_HEADER,
  PREVIEW_PROXY_RETRY_PARAM,
  PREVIEW_PROXY_REV_HEADER,
  PREVIEW_PROXY_STILL_PARAM,
  parsePreviewProxyBox,
  parseProxyPriorityHeader,
} from "@hyperframes/core";
import {
  GSAP_BASE_URL_META,
  GSAP_PLUGIN_LOAD_ATTR,
  NO_PATH_TWEEN_META,
  gsapCdnDist,
  motionPathBesideGsap,
  previewMotionPathSrc,
  namesMotionPath,
  normalizeGsapBaseUrl,
  normalizeGsapLocalRoot,
} from "@hyperframes/core/gsap-cdn";
import {
  findStartTags,
  headContentStart,
  injectTagsAtHeadStart,
  withDocumentSecret,
  withPreviewRuntime,
} from "@hyperframes/core/compiler/html-document";
import { hasAuthoredCode } from "../helpers/authoredCode.js";
import { THUMBNAIL_NO_AUTHORED_CODE_META } from "../helpers/screenshotClip.js";
import type { ResolvedProject, StudioApiAdapter } from "../types.js";
import { isProjectRootMissing, projectRelativePath } from "../helpers/safePath.js";
import {
  isPrivateProjectFileOff,
  resolveExistingProjectFileOff,
  resolveWithinProjectOff,
  statOrNull,
} from "../helpers/projectDisk.js";
import { getMimeType } from "../helpers/mime.js";
import { servesProjectPath } from "../helpers/outsideFile.js";
import { serveWhileOpen } from "../helpers/servedFiles.js";
import { isMedia, openRangeEnd } from "../helpers/mediaRange.js";
import { hasBaseElement } from "../helpers/subComposition.js";
import { isCompositionPath } from "../helpers/hfIdPersist.js";
import {
  runOffThread,
  ROOT_PREVIEW_DEADLINE_MS,
  SUB_COMPOSITION_DEADLINE_MS,
  SubCompositionDeadlineError,
  warmSubCompositionWorker,
  withinDeadline,
} from "../helpers/subCompositionBuild.js";
import { withRootImportMap } from "../helpers/rootImportMap.js";
import { withRootPathsRelative } from "../helpers/rootPaths.js";
import {
  htmlHasGsapCore,
  insertGsapCoreBeforeHeadPlugin,
  isGsapCoreUrl,
} from "../helpers/gsapCoreScript.js";
import {
  createProjectSignatureAsync,
  resolveProjectAndSignature,
} from "../helpers/projectSignature.js";
import {
  createStudioMotionRenderBodyScript,
  STUDIO_MOTION_PATH,
} from "../helpers/studioMotionRenderScript.js";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import { fileInAnyUnicodeFormOff } from "@hyperframes/parsers/asset-resolution";
import { fileStatStamp, settledFileTag } from "../helpers/fileVersion.js";
import { copyAddress, copyGivenUnderOldRev, rememberGivenCopy } from "../helpers/givenCopies.js";
import { PREVIEW_ASSET_REVISION_PARAM } from "@hyperframes/core/preview-quality";
import { recordPreviewBuiltOff, recordPreviewReadsOff } from "../helpers/previewReads.js";
import { isVariablesPayload, VARIABLES_PAYLOAD_ERROR } from "../helpers/variablesPayload.js";
import { injectPreviewVariables } from "../helpers/previewVariables.js";
import {
  proxyCopyProgress,
  resolveProxy,
  resolveStill,
  retryProxyCopy,
  ProxyCapacityError,
  ProxyTranscodeError,
  ProxyWaitTimeoutError,
  PROXY_PENDING_RETRY_AFTER_SECONDS,
  StillPastEndError,
} from "../helpers/proxyTranscoder.js";
import {
  decideMediaProxyEligibility,
  isProxyVariantRequest,
  probeAssetCodec,
  recordProxyRequest,
  resolveProxyVariantRequest,
  PROXY_VARIANT_CONFIG,
  type ProxyVariant,
} from "../helpers/mediaCodecMap.js";
import {
  isAutoProxyEnabled,
  injectMediaCodecMap,
  proxyEtagSalt,
  resolvePreviewMediaCodecProbeCache,
  type PreviewApiAdapter,
  type PreviewBuildStep,
} from "../helpers/mediaProxyPreview.js";
import { requestSubPath } from "../helpers/requestSubPath.js";
import { previewRefusalPage } from "../helpers/previewErrorPage.js";
import {
  createPreviewDocumentTickets,
  frameDocumentLoad,
  loadAskedByStudio,
  PREVIEW_DOCUMENT_PARAM,
} from "../helpers/previewDocumentTickets.js";
import { isCompositionTooLargeError } from "@hyperframes/core/compiler/composition-size-limit";
import { lazyPreviewImages } from "../helpers/lazyPreviewImages.js";
import { streamPreviewResponse } from "../helpers/streamPreviewShell.js";
import { corsProjectVideos } from "../helpers/captureVideos.js";
import { createJobSlots, JobAbandonedError, JobQueueFullError } from "../helpers/jobSlots.js";

const PROJECT_SIGNATURE_META = "hyperframes-project-signature";
const runStillJob = createJobSlots(4, 16);

function unbuiltMainHtml(html: string): string {
  const stamped = ensureHfIds(html);
  if (!/data-composition-file/i.test(stamped)) return stamped;
  const { document } = parseHTML(stamped);
  dropAuthoredCompositionFiles(document as unknown as Document);
  return document.toString();
}

function escapeGsapUrl(url: string): string {
  return url.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

function gsapScriptTag(file: string, baseUrl: string): string {
  return `<script src="${escapeGsapUrl(gsapCdnDist(undefined, baseUrl) + file)}"></script>`;
}

function injectProjectSignature(html: string, signature: string): string {
  const tag = `<meta name="${PROJECT_SIGNATURE_META}" content="${signature}">`;
  if (html.includes(`name="${PROJECT_SIGNATURE_META}"`)) {
    return html.replace(
      new RegExp(`<meta\\s+name=["']${PROJECT_SIGNATURE_META}["'][^>]*>`, "i"),
      tag,
    );
  }
  return insertBeforeCloseTag(html, "head", `${tag}\n`) ?? `${tag}\n${html}`;
}

function readStudioMotionManifestContent(projectDir: string): string {
  const manifestPath = join(projectDir, STUDIO_MOTION_PATH);
  if (!existsSync(manifestPath)) return "";
  try {
    return readFileSync(manifestPath, "utf-8");
  } catch {
    return "";
  }
}

function parseStudioMotionManifestContent(content: string): {
  hasMotion: boolean;
  hasCustomEase: boolean;
} {
  try {
    const parsed = JSON.parse(content) as {
      motions?: Array<{ customEase?: unknown }>;
    };
    const motions = Array.isArray(parsed.motions) ? parsed.motions : [];
    return {
      hasMotion: motions.length > 0,
      hasCustomEase: motions.some((motion) => Boolean(motion?.customEase)),
    };
  } catch {
    return { hasMotion: false, hasCustomEase: false };
  }
}

function injectScriptTagIntoHead(html: string, scriptTag: string): string {
  return insertBeforeCloseTag(html, "head", `${scriptTag}\n`) ?? `${scriptTag}\n${html}`;
}

function htmlHasCustomEase(html: string): boolean {
  return (
    /<script\b[^>]*src=["'][^"']*CustomEase/i.test(html) ||
    /\bwindow\.CustomEase\b/.test(html) ||
    /\bCustomEase\s*=\s*/.test(html)
  );
}

// A composition that drives motion via GSAP's `motionPath` (e.g. a studio-created
// motion path written into the single-source timeline) needs MotionPathPlugin
// registered before the timeline first renders — otherwise the initial seek
// throws "Invalid property motionPath ... Missing plugin?". Detect it anywhere in
// the bundle (the plugin registers globally, so sub-composition usage counts too).
function htmlUsesMotionPath(html: string): boolean {
  return namesMotionPath(html);
}

const SCRIPT_SRC_ATTR = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const GSAP_ON_ITS_CDN = /^https:\/\/cdn\.jsdelivr\.net\/npm\/gsap@[\d.]+\/dist\/[\w.-]+\.js$/;
const PROJECT_PREVIEW_BASE =
  /<base\b[^>]*\shref\s*=\s*["']\/api\/projects\/[^/"']+\/preview\/["']/i;

const MAX_READ_SCRIPT_BYTES = 4 * 1024 * 1024;
const SCRIPT_SCAN_MS = 1000;
// A page with more script tags than this is unsure, and unsure already means it preloads the plugin.
const MAX_SCANNED_SCRIPTS = 64;
const SCRIPT_READS_IN_FLIGHT = 8;

/** How the scan reaches a project's files: both off the event loop. */
interface ScriptFiles {
  resolve: (base: string, relativePath: string) => Promise<string | null>;
  read: (file: string, signal: AbortSignal) => Promise<string>;
}
const projectFiles: ScriptFiles = {
  resolve: resolveExistingProjectFileOff,
  read: (file, signal) => readFile(file, { encoding: "utf-8", signal }),
};

async function fileNamesNoPath(file: string, files: ScriptFiles, signal: AbortSignal) {
  const info = await statFile(file);
  if (!info.isFile() || info.size > MAX_READ_SCRIPT_BYTES || signal.aborted) return false;
  return !namesMotionPath(await files.read(file, signal));
}

function scriptTagAnswer(tag: string): boolean | { src: string } {
  if (tag.includes(RUNTIME_BOOTSTRAP_ATTR)) return true;
  if (/\stype\s*=\s*["']?module\b/i.test(tag)) return false;
  const match = SCRIPT_SRC_ATTR.exec(tag);
  if (!match) return true;
  const src = (match[1] ?? match[2] ?? match[3] ?? "").replace(/&amp;/gi, "&");
  if (GSAP_ON_ITS_CDN.test(src)) return true;
  return /^(?:[a-z][\w+.-]*:|\/)/i.test(src) ? false : { src };
}

async function inPool<T>(
  items: Iterable<T>,
  size: number,
  signal: AbortSignal,
  work: (item: T) => Promise<void>,
): Promise<void> {
  const pending = items[Symbol.iterator]();
  const worker = async () => {
    for (let next = pending.next(); !next.done && !signal.aborted; next = pending.next()) {
      await work(next.value);
    }
  };
  await Promise.all(Array.from({ length: size }, worker));
}

/** True only when no script the page loads can tween along a path: the page's text and each project script it loads
 * name no `motionPath`, and any other script is GSAP on its CDN. Unsure or late is false, and the page preloads. The
 * scan takes at most half of the time left before `requestDeadline`, so the preview itself keeps the rest. */
export async function provesNoPathTween(
  html: string,
  projectDir: string,
  requestDeadline = Number.POSITIVE_INFINITY,
  files = projectFiles,
): Promise<boolean> {
  if (namesMotionPath(html) || /\sdata-composition-src\s*=/i.test(html)) return false;
  if ((html.match(/<base\b/gi) ?? []).length !== 1 || !PROJECT_PREVIEW_BASE.test(html))
    return false;
  const now = performance.now();
  const deadline = now + Math.min(SCRIPT_SCAN_MS, (requestDeadline - now) / 2);
  if (deadline <= now) return false;
  const tags = findStartTags(html, "script");
  if (tags.length > MAX_SCANNED_SCRIPTS) return false;
  const srcs = new Set<string>();
  for (const start of tags) {
    const answer = scriptTagAnswer(html.slice(start, html.indexOf(">", start) + 1));
    if (answer === false) return false;
    if (answer !== true) srcs.add(answer.src);
  }
  // Aborted when a script names a path or the scan ends, so it stops every read it started.
  const scan = new AbortController();
  const byFile = new Map<string, Promise<boolean>>();
  const check = async (src: string) => {
    const file = await files.resolve(projectDir, decodeURIComponent(src.split(/[?#]/)[0]!));
    if (file === null) return false;
    let answer = byFile.get(file);
    if (!answer) byFile.set(file, (answer = fileNamesNoPath(file, files, scan.signal)));
    return answer;
  };
  const stopUnlessNoPath = async (src: string) => {
    if (!(await check(src).catch(() => false))) scan.abort();
  };
  try {
    await withinDeadline(
      inPool(srcs, SCRIPT_READS_IN_FLIGHT, scan.signal, stopUnlessNoPath),
      deadline,
      "scripts",
    );
    return !scan.signal.aborted;
  } catch {
    return false;
  } finally {
    scan.abort();
  }
}

function htmlHasMotionPathPlugin(html: string): boolean {
  return (
    /<script\b[^>]*src=["'][^"']*MotionPathPlugin/i.test(html) ||
    /\bwindow\.MotionPathPlugin\b/.test(html) ||
    /\bMotionPathPlugin\s*=\s*/.test(html)
  );
}

// The plugin goes right after the page's GSAP, beside it as the page wrote it. The cached tag is the same for every
// visitor, so a local root's origin is a stand-in: written as a path, it holds only under a same-origin base.
const PREVIEW_DOCUMENT = "http://preview.invalid/preview";

function pluginTagSrc(html: string, gsapFile: string | null, mirror: string | null): string | null {
  const baseHref = parseHTML(html).document.querySelector("base[href]")?.getAttribute("href");
  const baseUrl = new URL(
    baseHref && URL.canParse(baseHref, PREVIEW_DOCUMENT) ? baseHref : "",
    PREVIEW_DOCUMENT,
  );
  const href = previewMotionPathSrc({
    gsapFile,
    mirror,
    documentUrl: PREVIEW_DOCUMENT,
    baseUrl: baseUrl.href,
    pageOwned: true,
  });
  if (!href || !mirror) return href && gsapFile && motionPathBesideGsap(gsapFile);
  const own = new URL(PREVIEW_DOCUMENT).origin;
  if (new URL(href).origin !== own) return href;
  return baseUrl.origin === own ? href.slice(own.length) : null;
}

function injectMotionPathPluginIfNeeded(html: string, mirror: string | null = null): string {
  if (!htmlUsesMotionPath(html) || htmlHasMotionPathPlugin(html)) return html;
  const gsap = findGsapCoreScript(html);
  const src = pluginTagSrc(html, gsap?.src ?? null, mirror);
  if (!src) return html;
  if (!gsap) return injectScriptTagIntoHead(html, `<script src="${escapeGsapUrl(src)}"></script>`);
  const ordering = `${gsap.type ? ` type="${gsap.type}"` : ""}${gsap.defer ? " defer" : ""}`;
  const pluginTag = `<script${ordering} src="${escapeGsapUrl(src)}"></script>`;
  return html.slice(0, gsap.end) + "\n" + pluginTag + html.slice(gsap.end);
}

type GsapCoreScript = { src: string; type: string | null; defer: boolean; end: number };

function findGsapCoreScript(html: string): GsapCoreScript | null {
  const scripts = [...parseHTML(html).document.querySelectorAll("script")];
  // The scanner skips comments, raw text and templates, so its `<script` offsets line up with the DOM's scripts.
  const starts = findStartTags(html, "script");
  if (starts.length !== scripts.length) return null;
  const fileOf = (attributes: Map<string, string>) =>
    attributes.get("src") ?? attributes.get(INLINED_FILE_ATTR) ?? "";
  const at = scripts.findIndex((script) => isGsapCoreUrl(fileOf(lowerCaseAttributes(script))));
  if (at === -1) return null;
  const attributes = lowerCaseAttributes(scripts[at]!);
  const end = scriptCloseEnd(html, starts[at]!);
  if (end === 0) return null;
  return {
    src: fileOf(attributes),
    type: attributes.get("type") ?? null,
    defer: attributes.has("defer"),
    end,
  };
}

function lowerCaseAttributes(el: Element): Map<string, string> {
  return new Map([...el.attributes].map((a) => [a.name.toLowerCase(), a.value]));
}

/** Index just past the `</script>` that closes the script starting at `start`; 0 when it never closes. */
function scriptCloseEnd(html: string, start: number): number {
  const close = /<\/script/gi;
  close.lastIndex = start;
  const closeAt = close.exec(html)?.index;
  return closeAt === undefined ? 0 : html.indexOf(">", closeAt) + 1;
}

function injectStudioMotionDependencies(
  html: string,
  manifestContent: string,
  baseUrl: string,
): string {
  const manifest = parseStudioMotionManifestContent(manifestContent);
  if (!manifest.hasMotion) return html;
  let next = html;
  if (!htmlHasGsapCore(next)) {
    const core = gsapScriptTag("gsap.min.js", baseUrl);
    next = insertGsapCoreBeforeHeadPlugin(next, core) ?? injectScriptTagIntoHead(next, core);
  }
  if (manifest.hasCustomEase && !htmlHasCustomEase(next)) {
    next = injectScriptTagIntoHead(next, gsapScriptTag("CustomEase.min.js", baseUrl));
  }
  return next;
}

function readStudioMotion(
  projectDir: string,
  activeCompositionPath: string,
): { manifestContent: string; script: string } | null {
  const manifestContent = readStudioMotionManifestContent(projectDir);
  const script = createStudioMotionRenderBodyScript(manifestContent, {
    activeCompositionPath,
  });
  return script ? { manifestContent, script } : null;
}

function injectStudioMotionScript(html: string, script: string): string {
  const tag = `<script type="${AFTER_FONTS_SCRIPT_TYPE}">${script.replace(/<\/script/gi, "<\\/script")}</script>`;
  return insertBeforeCloseTag(html, "body", tag) ?? `${html}${tag}`;
}

const GSAP_FALLBACK_ATTR = "data-hf-gsap-fallback";
function gsapCdnFallbackScript(baseUrl: string): string {
  return `<script ${GSAP_FALLBACK_ATTR}>
(function(){
  var cdnBase=${scriptJson(gsapCdnDist(undefined, baseUrl))};
  var loaded={};
  function loadFallback(file){
    if(loaded[file])return loaded[file];
    return loaded[file]=new Promise(function(ok,fail){
      var s=document.createElement("script");
      s.src=cdnBase+file;s.hfGsapFallback=true;s.onload=ok;s.onerror=fail;
      document.head.appendChild(s);
    });
  }
  document.addEventListener("error",function(e){
    var t=e.target;
    if(!t||t.tagName!=="SCRIPT"||!t.src||t.hfGsapFallback||(t.hasAttribute&&t.hasAttribute(${scriptJson(GSAP_PLUGIN_LOAD_ATTR)})))return;
    var m=t.src.match(/gsap[^/]*\\/dist\\/(.+\\.js)/);
    if(m)loadFallback(m[1]).catch(function(){
      reportError(new Error("GSAP could not load from "+t.src+" or "+cdnBase+m[1]+", so this preview's animations will not play."));
    });
  },true);
})();
</script>`;
}

function injectGsapCdnFallback(html: string, baseUrl: string): string {
  if (html.includes(GSAP_FALLBACK_ATTR)) return html;
  const at = headContentStart(html);
  return html.slice(0, at) + gsapCdnFallbackScript(baseUrl) + html.slice(at);
}

/**
 * Parse the `?variables=` query param. Absent/empty → null (no injection).
 * Invalid JSON or a non-object payload is a caller error — surfaced as a 400
 * by the routes rather than silently previewing with defaults.
 */
function parsePreviewVariablesParam(
  raw: string | undefined,
): { ok: true; values: Record<string, unknown> | null } | { ok: false; error: string } {
  if (raw === undefined || raw === "") return { ok: true, values: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "variables must be valid JSON" };
  }
  if (!isVariablesPayload(parsed)) {
    return { ok: false, error: VARIABLES_PAYLOAD_ERROR };
  }
  return { ok: true, values: parsed };
}

/** ETag salt so cached previews revalidate when the variable values change. */
export function variablesEtagSalt(raw: string | undefined): string {
  if (!raw) return "";
  return `:vars:${createHash("sha1").update(raw).digest("hex").slice(0, 12)}`;
}

/**
 * Read + parse `?variables=` for a preview route. `error` present → the
 * route should 400; otherwise `values` is the override object (or null when
 * the param is absent) and `raw` feeds the ETag salt.
 */
export function previewVariablesFromRequest(rawVariables: string | undefined):
  | { error: string }
  | {
      error?: undefined;
      raw: string | undefined;
      values: Record<string, unknown> | null;
    } {
  const parse = parsePreviewVariablesParam(rawVariables);
  if (!parse.ok) return { error: parse.error };
  return { raw: rawVariables, values: parse.values };
}

/** Captures screenshot right after a seek, so they get every image eager; media loads near the playhead. */
export const PREVIEW_CAPTURE_PARAM = "hf-capture";
export const PREVIEW_PROXY_PARAM = "hf-proxy";

export function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

// First on the window: keeps errors raised before Studio's console capture, and stops an extension's own for all.
const earlyErrorsScript = (
  runtimeUrl: string,
) => `<script>(function(){var seen=window.${STUDIO_PREVIEW_ERRORS}=[],kinds=window.${STUDIO_PREVIEW_ERROR_KINDS}=[],known={SyntaxError:1,TypeError:1,ReferenceError:1,RangeError:1},runtime=${scriptJson(new URL(runtimeUrl, "http://x").pathname)};
function fromExtension(e){try{var extension=${EXTENSION_URL},thrown=e.error,stack=thrown==null?"":thrown.stack;
if(typeof stack!=="string"&&thrown instanceof DOMException)stack="";
return String(e.filename).search(extension)===0&&typeof stack==="string"&&stack.split("\\n").every(function(line){return !${STACK_FRAME}.test(line)||extension.test(line)})}catch(_){return false}}
addEventListener("error",function(e){if(fromExtension(e)){e.stopImmediatePropagation();return}
var message=e.message||String(e);seen.push(message);
var name,path="";
try{name=e.error&&e.error.constructor&&e.error.constructor.name;var url=e.filename&&new URL(e.filename,window.location.href);if(url&&url.origin===window.location.origin)path=url.pathname}catch(_){}
var kind={name:known[name]===1?name:"other",origin:!path?"unknown":path===runtime?"runtime":path.indexOf("/api/projects/")===0?"project":"studio"};kinds.push(kind);
if(!document.querySelector('meta[name="${PREVIEW_FOR_ANOTHER_SITE_META}"]'))try{parent.postMessage({source:"hf-preview",type:"${STUDIO_PREVIEW_ERROR_MESSAGE}",message:message,origin:kind.origin},"*")}catch(_){}});})();</script>`;

export function injectStudioPreviewAugmentations(
  html: string,
  runtimeUrl: string,
  signature: string,
  projectDir: string,
  activeCompositionPath: string,
  options: {
    capture: boolean;
    gsapBaseUrl: string;
    gsapMirror?: string | null;
    sandboxedCapture: boolean;
    pathFree?: boolean;
  },
): string {
  const studioMotion = readStudioMotion(projectDir, activeCompositionPath);
  const noTimelineToCome =
    options.capture && !studioMotion && !hasAuthoredCode(html)
      ? `<meta name="${THUMBNAIL_NO_AUTHORED_CODE_META}">`
      : "";
  const marked = options.capture
    ? injectTagsAtHeadStart(
        options.sandboxedCapture ? corsProjectVideos(html) : html,
        `<meta name="${STUDIO_PREVIEW_MARK_META}" content="${STUDIO_PREVIEW_CAPTURE_MODE}">${noTimelineToCome}`,
      )
    : injectTagsAtHeadStart(
        lazyPreviewImages(html),
        `<meta name="${STUDIO_PREVIEW_MARK_META}">${earlyErrorsScript(runtimeUrl)}`,
      );
  const withFallback = injectGsapCdnFallback(
    injectProjectSignature(
      injectTagsAtHeadStart(
        marked,
        (options.gsapMirror
          ? `<meta name="${GSAP_BASE_URL_META}" content="${escapeGsapUrl(options.gsapMirror)}">`
          : "") + (!studioMotion && options.pathFree ? `<meta name="${NO_PATH_TWEEN_META}">` : ""),
      ),
      signature,
    ),
    options.gsapBaseUrl,
  );
  // Studio motion's GSAP core goes in first, so a MotionPathPlugin injected next lands after it.
  const withMotionDependencies = studioMotion
    ? injectStudioMotionDependencies(
        withFallback,
        studioMotion.manifestContent,
        options.gsapBaseUrl,
      )
    : withFallback;
  const withPlugin = injectMotionPathPluginIfNeeded(
    withMotionDependencies,
    options.gsapMirror ?? null,
  );
  return studioMotion ? injectStudioMotionScript(withPlugin, studioMotion.script) : withPlugin;
}

function orPastDeadline<T>(
  work: Promise<T>,
  deadline: number,
  compPath: string,
  without: T,
): Promise<T> {
  return withinDeadline(work, deadline, compPath).catch((error) => {
    if (error instanceof SubCompositionDeadlineError) return without;
    throw error;
  });
}

async function transformPreviewHtml(
  html: string,
  adapter: StudioApiAdapter,
  project: { id: string; dir: string; title?: string; sessionId?: string },
  activeCompositionPath: string,
): Promise<string> {
  if (!adapter.transformPreviewHtml) return html;
  try {
    return await adapter.transformPreviewHtml({
      html,
      project,
      activeCompositionPath,
    });
  } catch (err) {
    console.warn("[Studio] preview transform failed, using original HTML:", terminalFailure(err));
    return html;
  }
}

async function resolveProjectMainFileOff(
  projectDir: string,
  projectId: string,
): Promise<{ filePath: string; compositionPath: string } | null> {
  const indexPath = join(projectDir, "index.html");
  const blockHtmlPath = join(projectDir, `${projectId}.html`);
  await recordPreviewReadsOff(projectDir, [indexPath, blockHtmlPath]);
  const existsAndNotPrivate = async (file: string) =>
    (await statOrNull(file)) !== null && !(await isPrivateProjectFileOff(projectDir, file));
  if (await existsAndNotPrivate(indexPath)) {
    return { filePath: indexPath, compositionPath: "index.html" };
  }
  if (await existsAndNotPrivate(blockHtmlPath)) {
    return { filePath: blockHtmlPath, compositionPath: `${projectId}.html` };
  }
  return null;
}

async function resolveProjectMainHtmlOff(
  projectDir: string,
  projectId: string,
): Promise<{ html: string; compositionPath: string } | null> {
  const found = await resolveProjectMainFileOff(projectDir, projectId);
  if (!found) return null;
  return {
    html: await readFile(found.filePath, "utf-8"),
    compositionPath: found.compositionPath,
  };
}

/** The bundler options every adapter's `bundle()` uses. This route serves project files under a
 * `<base href>`, so assets keep their URLs: inlined base64 multiplies the document per reference.
 * The lint route owns linting, so the bundle skips its own contract lint. */
export const PREVIEW_BUNDLE_OPTIONS = {
  runtime: "placeholder",
  inlineAssets: false,
  staticGuard: false,
  sceneParts: true,
} as const satisfies BundleOptions;

const previewBaseHref = (projectId: string) =>
  `/api/projects/${encodeURIComponent(projectId)}/preview/`;

export const withPreviewBase = (html: string, projectId: string) => {
  const base = previewBaseHref(projectId);
  const mapped = withRootImportMap(withRootPathsRelative(html, base), base);
  return hasBaseElement(mapped) ? mapped : injectTagsAtHeadStart(mapped, `<base href="${base}">`);
};

/** The GSAP root the preview rewrites to, and the same root when someone configured it (else null). */
function resolvePreviewGsap(adapter: PreviewApiAdapter): {
  gsapBaseUrl: string;
  gsapMirror: string | null;
} {
  const configured = process.env.HYPERFRAMES_GSAP_BASE_URL;
  if (configured?.trim() || !adapter.gsapLocalRoot) {
    try {
      const gsapBaseUrl = normalizeGsapBaseUrl(configured);
      return { gsapBaseUrl, gsapMirror: configured?.trim() ? gsapBaseUrl : null };
    } catch (cause) {
      throw new Error(
        "Invalid HYPERFRAMES_GSAP_BASE_URL: use an absolute HTTPS npm mirror root (plain HTTP only for localhost) without credentials, query, or fragment",
        { cause },
      );
    }
  }
  const gsapBaseUrl = normalizeGsapLocalRoot(adapter.gsapLocalRoot);
  return { gsapBaseUrl, gsapMirror: gsapBaseUrl };
}

interface StepTiming {
  step: PreviewBuildStep;
  durationMs: number;
}

interface BuiltPreview {
  html: string;
  timings: StepTiming[];
  cacheable: boolean;
}

async function runPreviewStep<T>(
  adapter: PreviewApiAdapter,
  timings: StepTiming[],
  step: PreviewBuildStep,
  bytes: (() => number) | null,
  run: () => Promise<T>,
): Promise<T> {
  const started = performance.now();
  try {
    const trace = adapter.tracePreviewStep;
    if (!trace) return await run();
    let resolved = false;
    let result!: T;
    let runFailed = false;
    const runOnce = async () => {
      try {
        result = await run();
        resolved = true;
        return result;
      } catch (error) {
        runFailed = true;
        throw error;
      }
    };
    try {
      return await trace(step, bytes ? bytes() : null, runOnce);
    } catch (error) {
      if (runFailed) throw error;
      console.warn(
        `[Studio] preview tracePreviewStep(${terminalText(step)}) failed:`,
        terminalFailure(error),
      );
      return resolved ? result : await run();
    }
  } finally {
    timings.push({ step, durationMs: performance.now() - started });
  }
}

async function injectMediaCodecMapWithinDeadline(
  html: string,
  adapter: PreviewApiAdapter,
  projectDir: string,
  compPath: string,
  probeCache: ReturnType<typeof resolvePreviewMediaCodecProbeCache>,
  deadline: number,
): Promise<{ html: string; timedOut: boolean }> {
  const cancel = new AbortController();
  try {
    return {
      html: await withinDeadline(
        injectMediaCodecMap(html, adapter, projectDir, compPath, probeCache, cancel.signal),
        deadline,
        compPath,
      ),
      timedOut: false,
    };
  } catch (error) {
    if (error instanceof SubCompositionDeadlineError) {
      cancel.abort();
      return { html, timedOut: true };
    }
    throw error;
  }
}

async function signatureMatchesWithinDeadline(
  projectDir: string,
  signature: string,
  deadline: number,
  compPath: string,
): Promise<boolean> {
  const cancel = new AbortController();
  try {
    return (
      (await withinDeadline(
        createProjectSignatureAsync(projectDir, undefined, cancel.signal),
        deadline,
        compPath,
      )) === signature
    );
  } catch (error) {
    if (error instanceof SubCompositionDeadlineError) {
      cancel.abort();
      return false;
    }
    throw error;
  }
}

function serverTimingHeader(timings?: readonly StepTiming[]): string | undefined {
  if (!timings?.length) return undefined;
  return timings.map(({ step, durationMs }) => `${step};dur=${durationMs.toFixed(1)}`).join(", ");
}

const OUT_OF_SPACE = /ENOSPC|EDQUOT|No space left|Dis[ck] quota/i;

function copyFailureWithoutPaths(err: unknown): string {
  if (err instanceof ProxyTranscodeError) return err.message;
  const { code, errno, syscall = "" } = (err ?? {}) as NodeJS.ErrnoException;
  if (!code) return "proxy transcode failed";
  const name = errno === -constants.errno.EDQUOT ? "EDQUOT" : code;
  const call = syscall && ` (${syscall.split(" ")[0]})`;
  return `proxy transcode failed: ${name}${call}`;
}

export function registerPreviewRoutes(
  api: Hono,
  adapter: PreviewApiAdapter,
  {
    sandboxThumbnailCaptures = false,
    rootPreviewDeadlineMs,
    subCompositionDeadlineMs,
  }: {
    sandboxThumbnailCaptures?: boolean;
    rootPreviewDeadlineMs?: number;
    subCompositionDeadlineMs?: number;
  } = {},
): void {
  const { gsapBaseUrl, gsapMirror } = resolvePreviewGsap(adapter);
  const gsapSource = `${gsapBaseUrl}|${gsapMirror ?? "unset"}`;
  const gsapEtagSalt = `:gsap:${createHash("sha1").update(gsapSource).digest("hex").slice(0, 12)}`;
  const previewCacheHeaders = (etag: string, timings?: readonly StepTiming[]) => {
    const serverTiming = serverTimingHeader(timings);
    return {
      "Cache-Control": "private, no-cache",
      ETag: etag,
      ...(serverTiming && { "Server-Timing": serverTiming }),
    };
  };
  const previewNoStoreHeaders = (timings?: readonly StepTiming[]) => {
    const serverTiming = serverTimingHeader(timings);
    return {
      "Cache-Control": "no-store",
      ...(serverTiming && { "Server-Timing": serverTiming }),
    };
  };
  const tickets = createPreviewDocumentTickets();
  api.get("/projects/:id/preview-ticket", (c) =>
    c.json(tickets.mint(c.req.param("id"), c.req.query("path")), 200, {
      "Cache-Control": "no-store",
    }),
  );
  const spendFrameTicket = (c: Context, path: string): string | null | undefined => {
    const ticket = c.req.query(PREVIEW_DOCUMENT_PARAM);
    if (ticket === undefined || !frameDocumentLoad(c.req.raw.headers)) return undefined;
    const secret = tickets.spend(ticket, c.req.param("id") ?? "", path);
    return loadAskedByStudio(c.req.raw.headers) ? secret : null;
  };
  const ticketed = (c: Context, path: string) => {
    const secret = spendFrameTicket(c, path);
    if (secret === undefined) return null;
    return (html: string, timings?: readonly StepTiming[]) =>
      c.html(
        secret ? withDocumentSecret(html, secret, adapter.runtimeUrl) : html,
        200,
        previewNoStoreHeaders(timings),
      );
  };

  // One probe cache per server instance (this function runs once per
  // registered API), reused across every preview request so the mtime-cache
  // benefit in scanProjectMediaCodecMap actually applies.
  const mediaCodecProbeCache = resolvePreviewMediaCodecProbeCache(adapter);

  // A build is a function of the project content its ETag names, so it is served again until the
  // content changes, to a cold browser as well as a revalidating one.
  const builtPreviews = new Map<string, string>();
  const rememberPreview = (key: string, html: string) => {
    builtPreviews.delete(key);
    builtPreviews.set(key, html);
    if (builtPreviews.size > 4) builtPreviews.delete(builtPreviews.keys().next().value!);
  };

  // Concurrent requests for one document (an early prefetch and the player's own load) share a build.
  const previewBuilds = new Map<string, Promise<BuiltPreview | null>>();

  // fallow-ignore-next-line complexity
  async function buildPreview(
    project: ResolvedProject,
    previewVariables: Record<string, unknown> | null,
    builtKey: string,
    capture: boolean,
    signature: string,
  ): Promise<BuiltPreview | null> {
    const diskMainFile = await resolveProjectMainFileOff(project.dir, project.id);
    warmSubCompositionWorker();
    const timings: StepTiming[] = [];
    const rootDeadline = performance.now() + (rootPreviewDeadlineMs ?? ROOT_PREVIEW_DEADLINE_MS);
    try {
      const reads: string[] = [];
      let bundled = await withinDeadline(
        adapter
          .bundle(project.dir, {
            stampHfIds: true,
            onRead: (filePath) => reads.push(filePath),
            privateFiles: "studio",
          })
          .finally(() => recordPreviewReadsOff(project.dir, reads)),
        rootDeadline,
        diskMainFile?.compositionPath ?? "index.html",
      );
      let mainCompositionPath = diskMainFile?.compositionPath ?? "index.html";
      if (!bundled) {
        if (!diskMainFile) return null;
        bundled = unbuiltMainHtml(await readFile(diskMainFile.filePath, "utf-8"));
        mainCompositionPath = diskMainFile.compositionPath;
      }
      // <base> and root paths under it, before the runtime adds the server's own root path
      const based = await runPreviewStep(
        adapter,
        timings,
        "base",
        () => Buffer.byteLength(bundled!),
        () =>
          runOffThread(
            {
              kind: "base",
              html: bundled!,
              projectId: project.id,
              projectDir: project.dir,
              runtimeUrl: adapter.runtimeUrl,
            },
            rootDeadline,
            mainCompositionPath,
          ),
      );
      bundled = based.html;
      await recordPreviewReadsOff(project.dir, based.references);
      await recordPreviewBuiltOff(project.dir);

      // The passes that parse the page run on the build worker (a capture page builds while a film plays); the
      // host's transform and the media probes stay here.
      const transformed = await withinDeadline(
        transformPreviewHtml(bundled, adapter, project, mainCompositionPath),
        rootDeadline,
        mainCompositionPath,
      );
      const pathFree = await runPreviewStep(
        adapter,
        timings,
        "path-check",
        () => Buffer.byteLength(transformed),
        () => provesNoPathTween(transformed, project.dir, rootDeadline),
      );
      const options = {
        capture,
        gsapBaseUrl,
        gsapMirror,
        sandboxedCapture: sandboxThumbnailCaptures,
        pathFree,
      };
      const job = {
        runtimeUrl: adapter.runtimeUrl,
        signature,
        projectDir: project.dir,
        compPath: mainCompositionPath,
      };
      bundled = await runPreviewStep(
        adapter,
        timings,
        "finish",
        () => Buffer.byteLength(transformed),
        () =>
          runOffThread(
            {
              kind: "finish",
              html: transformed,
              ...job,
              options,
              ...(previewVariables && { variables: previewVariables }),
            },
            rootDeadline,
            mainCompositionPath,
          ),
      );
      const probed = await runPreviewStep(
        adapter,
        timings,
        "media-probe",
        () => Buffer.byteLength(bundled!),
        () =>
          injectMediaCodecMapWithinDeadline(
            bundled!,
            adapter,
            project.dir,
            mainCompositionPath,
            mediaCodecProbeCache,
            rootDeadline,
          ),
      );
      bundled = probed.html;
      if (!probed.timedOut && performance.now() < rootDeadline) {
        const ignore = [`meta[name="${PROJECT_SIGNATURE_META}"]`];
        bundled = await runPreviewStep(
          adapter,
          timings,
          "parts",
          () => Buffer.byteLength(bundled!),
          () =>
            runOffThread(
              { kind: "parts", html: bundled!, ignore },
              rootDeadline,
              mainCompositionPath,
            ),
        );
      }
      const unchanged =
        !probed.timedOut &&
        performance.now() < rootDeadline &&
        (await runPreviewStep(adapter, timings, "post-signature", null, () =>
          signatureMatchesWithinDeadline(project.dir, signature, rootDeadline, mainCompositionPath),
        ));
      if (unchanged) {
        rememberPreview(builtKey, bundled);
        if (!capture) await adapter.previewDocuments?.write(builtKey, bundled);
      }
      return { html: bundled, timings, cacheable: unchanged };
    } catch (error) {
      if (isCompositionTooLargeError(error))
        return {
          html: previewRefusalPage(error.message, adapter.runtimeUrl),
          timings,
          cacheable: false,
        };
      console.warn(
        "[Studio] preview build failed, building from the saved file:",
        terminalFailure(error),
      );
      // Re-read disk on bundle failure so we serve the latest file content,
      // not the pre-request snapshot that may have been saved over.
      const fallback = await resolveProjectMainHtmlOff(project.dir, project.id);
      if (fallback) {
        const fallbackHtml = withPreviewRuntime(
          withPreviewBase(unbuiltMainHtml(fallback.html), project.id),
          adapter.runtimeUrl,
        );
        const deadline = performance.now() + SUB_COMPOSITION_DEADLINE_MS;
        const fallbackPage = await orPastDeadline(
          transformPreviewHtml(fallbackHtml, adapter, project, fallback.compositionPath),
          deadline,
          fallback.compositionPath,
          fallbackHtml,
        );
        const fallbackPathFree = await runPreviewStep(
          adapter,
          timings,
          "path-check",
          () => Buffer.byteLength(fallbackPage),
          () => provesNoPathTween(fallbackPage, project.dir, rootDeadline),
        );
        let fallbackAugmented = injectStudioPreviewAugmentations(
          fallbackPage,
          adapter.runtimeUrl,
          signature,
          project.dir,
          fallback.compositionPath,
          {
            capture,
            gsapBaseUrl,
            gsapMirror,
            sandboxedCapture: sandboxThumbnailCaptures,
            pathFree: fallbackPathFree,
          },
        );
        if (previewVariables) {
          fallbackAugmented = injectPreviewVariables(fallbackAugmented, previewVariables);
        }
        const fallbackProbed = await runPreviewStep(
          adapter,
          timings,
          "media-probe",
          () => Buffer.byteLength(fallbackAugmented),
          () =>
            injectMediaCodecMapWithinDeadline(
              fallbackAugmented,
              adapter,
              project.dir,
              fallback.compositionPath,
              mediaCodecProbeCache,
              rootDeadline,
            ),
        );
        return { html: fallbackProbed.html, timings, cacheable: false };
      }
      return null;
    }
  }

  // Bundled composition preview
  // fallow-ignore-next-line complexity
  api.get("/projects/:id/preview", async (c) => {
    const resolved = await resolveProjectAndSignature(adapter, c.req.param("id"));
    if (!resolved) return c.json({ error: "not found" }, 404);
    const { project, signature } = resolved;

    // fallow-ignore-next-line code-duplication
    const vars = previewVariablesFromRequest(c.req.query("variables"));
    if (vars.error !== undefined) return c.json({ error: vars.error }, 400);
    const previewVariables = vars.values;
    const capture = c.req.query(PREVIEW_CAPTURE_PARAM) !== undefined;
    const stills = capture && c.req.query(CAPTURE_STILLS) !== undefined;
    const marked = (html: string) =>
      stills ? injectTagsAtHeadStart(html, `<meta name="${CAPTURE_STILLS}">`) : html;

    const etag = `"preview:${signature}${gsapEtagSalt}${variablesEtagSalt(vars.raw)}${capture ? ":capture" : ""}${stills ? ":stills" : ""}"`;
    const secret = spendFrameTicket(c, "");
    const once = secret !== undefined;
    const finalizeHtml = (html: string) => {
      const next = marked(html);
      return secret ? withDocumentSecret(next, secret, adapter.runtimeUrl) : next;
    };
    const answer = (html: string, timings?: readonly StepTiming[], cacheable = true) =>
      c.html(
        finalizeHtml(html),
        200,
        !once && cacheable ? previewCacheHeaders(etag, timings) : previewNoStoreHeaders(timings),
      );
    const ifNoneMatch = c.req.header("If-None-Match");
    if (!once && ifNoneMatch === etag) {
      return new Response(null, {
        status: 304,
        headers: previewCacheHeaders(etag),
      });
    }
    const builtKey = `${project.id}\n${etag}`;
    const cached = builtPreviews.get(builtKey) ?? (await adapter.previewDocuments?.read(builtKey));
    if (cached) {
      rememberPreview(builtKey, cached);
      return answer(cached);
    }
    let pending = previewBuilds.get(builtKey);
    if (!pending) {
      pending = buildPreview(project, previewVariables, builtKey, capture, signature).finally(() =>
        previewBuilds.delete(builtKey),
      );
      previewBuilds.set(builtKey, pending);
    }
    if (adapter.streamPreviewShell && !capture && c.req.method === "GET") {
      const hasEntry =
        (await statOrNull(join(project.dir, "index.html")))?.isFile() ||
        (await statOrNull(join(project.dir, `${project.id}.html`)))?.isFile();
      if (hasEntry) {
        return streamPreviewResponse({
          runtimeUrl: adapter.runtimeUrl,
          gsapBaseUrl,
          pending: pending.then((built) => (built ? finalizeHtml(built.html) : null)),
        });
      }
    }
    const built = await pending;
    if (!built) return c.text("not found", 404);
    return answer(built.html, built.timings, built.cacheable);
  });

  // Sub-composition preview
  // fallow-ignore-next-line complexity
  api.get("/projects/:id/preview/comp/*", async (c) => {
    const resolved = await resolveProjectAndSignature(adapter, c.req.param("id"));
    if (!resolved) return c.json({ error: "not found" }, 404);
    const { project, signature } = resolved;

    // fallow-ignore-next-line code-duplication
    const vars = previewVariablesFromRequest(c.req.query("variables"));
    if (vars.error !== undefined) return c.json({ error: vars.error }, 400);
    const previewVariables = vars.values;
    const requested = requestSubPath(c.req.url, "projects/:id/preview/comp");
    const compFile =
      requested === null ? null : await resolveWithinProjectOff(project.dir, requested);
    // The sub-composition document takes its head from the root.
    await recordPreviewReadsOff(project.dir, compFile ? [compFile, "index.html"] : ["index.html"]);
    if (!compFile || !(await statOrNull(compFile))?.isFile()) {
      return c.text("not found", 404);
    }
    const compPath = projectRelativePath(project.dir, compFile);
    if (!isCompositionPath(compPath)) return c.text("not found", 404);

    // "v2" salts the etag for the hf-id-pinning change below: a client holding
    // a pre-pin cached response (preview-only ids, unstamped disk file) must
    // not revalidate to a 304 that skips the pin.
    const compPathHash = createHash("sha1").update(compPath).digest("hex");
    const capture = c.req.query(PREVIEW_CAPTURE_PARAM) !== undefined;
    const etag = `"comp:v2:${compPathHash}:${signature}${gsapEtagSalt}${variablesEtagSalt(vars.raw)}${capture ? ":capture" : ""}"`;
    const once = ticketed(c, `comp/${compPath}`);
    const ifNoneMatch = c.req.header("If-None-Match");
    if (!once && ifNoneMatch === etag) {
      return new Response(null, {
        status: 304,
        headers: previewCacheHeaders(etag),
      });
    }

    const baseHref = previewBaseHref(project.id);
    // A shared project's page can be anything: every pass that parses it runs on the build worker, and the request
    // has one deadline, the host's transform and the media probes included.
    const deadline = performance.now() + (subCompositionDeadlineMs ?? SUB_COMPOSITION_DEADLINE_MS);
    const job = { projectDir: project.dir, compPath, runtimeUrl: adapter.runtimeUrl };
    const timings: StepTiming[] = [];
    try {
      const built = await runPreviewStep(adapter, timings, "build", null, () =>
        runOffThread(
          { kind: "build", ...job, compFile, baseHref, gsapBaseUrl },
          deadline,
          compPath,
        ),
      );
      if (!built) return c.text("not found", 404);
      if ("refused" in built)
        return c.html(previewRefusalPage(built.refused, adapter.runtimeUrl), 200);
      await recordPreviewReadsOff(project.dir, built.references);
      const transformed = await withinDeadline(
        transformPreviewHtml(built.html, adapter, project, compPath),
        deadline,
        compPath,
      );
      const pathFree = await runPreviewStep(
        adapter,
        timings,
        "path-check",
        () => Buffer.byteLength(transformed),
        () => provesNoPathTween(transformed, project.dir, deadline),
      );
      const options = {
        capture,
        gsapBaseUrl,
        gsapMirror,
        sandboxedCapture: sandboxThumbnailCaptures,
        pathFree,
      };
      const finish = { kind: "finish" as const, ...job, html: transformed, signature, options };
      const html = await runPreviewStep(
        adapter,
        timings,
        "finish",
        () => Buffer.byteLength(transformed),
        () =>
          runOffThread(
            { ...finish, ...(previewVariables && { variables: previewVariables }) },
            deadline,
            compPath,
          ),
      );
      const page = await runPreviewStep(
        adapter,
        timings,
        "media-probe",
        () => Buffer.byteLength(html),
        () => {
          const cancel = new AbortController();
          return withinDeadline(
            injectMediaCodecMap(
              html,
              adapter,
              project.dir,
              compPath,
              mediaCodecProbeCache,
              cancel.signal,
            ),
            deadline,
            compPath,
          ).catch((error) => {
            if (error instanceof SubCompositionDeadlineError) cancel.abort();
            throw error;
          });
        },
      );
      return once ? once(page, timings) : c.html(page, 200, previewCacheHeaders(etag, timings));
    } catch (error) {
      if (error instanceof SubCompositionDeadlineError) {
        const serverTiming = serverTimingHeader(timings);
        const headers = {
          ...(error.queued && { "Retry-After": "5" }),
          ...(serverTiming && { "Server-Timing": serverTiming }),
        };
        return c.text(error.message, 503, Object.keys(headers).length ? headers : undefined);
      }
      throw error;
    }
  });

  // Static asset serving (with range request support for audio/video seeking)
  // fallow-ignore-next-line complexity
  api.get("/projects/:id/preview/*", async (c) => {
    const project = await adapter.resolveProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    const subPath = requestSubPath(c.req.url, "projects/:id/preview");
    if (subPath === null) return c.text("not found", 404);
    spendFrameTicket(c, subPath);
    // A link out of the project serves what a render of it brings in. Composition source files still
    // use resolveWithinProject because saves write their data-hf-id values.
    const candidate = await fileInAnyUnicodeFormOff(project.dir, resolve(project.dir, subPath));
    const file = (await servesProjectPath(adapter, project.dir, candidate)) ? candidate : null;
    if (!file) return c.text("not found", 404);
    if (await isPrivateProjectFileOff(project.dir, file)) {
      if (new URL(c.req.url).searchParams.has(PREVIEW_PROXY_PARAM)) return c.text("not found", 404);
      const font = await referencedFontResponse(project.dir, subPath, c.req.raw.method);
      if (!font) return c.text("not found", 404);
      try {
        await recordPreviewReadsOff(project.dir, [file]);
        return font;
      } catch {
        await font.body?.cancel();
        return c.text("not found", 404);
      }
    }
    const recorded = await recordPreviewReadsOff(project.dir, [file]).then(
      () => true,
      () => false,
    );
    if (!recorded) return c.text("not found", 404);
    const stat = await statOrNull(file);
    if (!stat?.isFile()) {
      return c.text("not found", 404);
    }
    const contentType = getMimeType(subPath);
    const isText = /\.(html|css|js|json|svg|txt|md|cube)$/i.test(subPath);

    // `?hf-proxy=` follows the asset's alpha-aware proxy variant. The
    // param value must be recognized (matching play/staticProjectServer),
    // only a video asset can be proxied, and only when auto-proxy is enabled
    // for this adapter/project. Checked BEFORE any transcode or 304 shortcut
    // so a bogus/disabled request never spawns ffmpeg.
    const proxyParam = c.req.query(PREVIEW_PROXY_PARAM);
    const boxParam = c.req.query(PREVIEW_PROXY_BOX_PARAM);
    const proxyBox = boxParam === undefined ? undefined : parsePreviewProxyBox(boxParam);
    const lightRequested = c.req.query(PREVIEW_PROXY_LIGHT_PARAM) !== undefined;
    if (
      proxyBox === null ||
      (proxyBox && (proxyParam === undefined || proxyParam === "audio")) ||
      (lightRequested && !proxyBox)
    ) {
      return c.text("not found", 404);
    }
    const rev = c.req.query(PREVIEW_ASSET_REVISION_PARAM);
    const address =
      proxyParam === undefined ? null : copyAddress(file, proxyParam, boxParam, lightRequested);
    const keptForOldPage =
      address &&
      rev !== undefined &&
      rev !== fileStatStamp(stat) &&
      !c.req.query(PREVIEW_PROXY_STILL_PARAM)
        ? await copyGivenUnderOldRev(address, rev)
        : null;
    let proxyVariant: ProxyVariant | undefined;
    if (proxyParam !== undefined && !keptForOldPage) {
      if (
        !isProxyVariantRequest(proxyParam) ||
        !contentType.startsWith("video/") ||
        !isAutoProxyEnabled(adapter)
      ) {
        return c.text("not found", 404);
      }
      const facts = await probeAssetCodec(file, undefined, mediaCodecProbeCache);
      const eligibility = decideMediaProxyEligibility(
        facts,
        lightRequested ? proxyBox : undefined,
        proxyParam,
      );
      if (!eligibility.eligible) {
        return c.text(`media proxy unavailable: ${eligibility.reason}`, 422);
      }
      if (!facts) return c.text("media proxy unavailable: unknown_codec", 422);
      proxyVariant = resolveProxyVariantRequest(proxyParam, facts) ?? undefined;
      if (!proxyVariant) {
        return c.text("media proxy variant does not match asset", 422);
      }
    }

    // One frame of the video stands in for its copy while that is made; same gate as the copy.
    const stillParam = c.req.query(PREVIEW_PROXY_STILL_PARAM);
    if (stillParam !== undefined) {
      const at = Number(stillParam);
      if (
        stillParam === "" ||
        !Number.isFinite(at) ||
        at < 0 ||
        !proxyVariant ||
        proxyVariant === "audio"
      ) {
        return c.text("not found", 404);
      }
      try {
        const inSlot = (make: () => Promise<string>) => runStillJob(make, c.req.raw.signal);
        const ask = () => resolveStill(project.dir, file, at, proxyBox, inSlot, c.req.raw.signal);
        const still = await ask().catch((err) =>
          err instanceof JobAbandonedError && !c.req.raw.signal.aborted
            ? ask()
            : Promise.reject(err),
        );
        return new Response(await readFile(still), {
          headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=3600" },
        });
      } catch (err) {
        if (err instanceof JobQueueFullError) {
          return c.text(err.message, 503, { "Retry-After": "5" });
        }
        if (err instanceof StillPastEndError) return c.text("not found", 404);
        if (isProjectRootMissing(err)) throw err;
        return c.text("media still failed", 502);
      }
    }

    const tag = settledFileTag(stat);
    const etag = !keptForOldPage && tag && `"${tag}${proxyEtagSalt(proxyVariant, proxyBox)}"`;
    const outOfDiskCache = isText || isMedia(contentType);
    const cacheHeaders: Record<string, string> = {
      "Cache-Control": outOfDiskCache ? "no-store" : "private, no-cache",
      ...(!isText && etag && { ETag: etag }),
    };

    if (!isText && etag) {
      const ifNoneMatch = c.req.header("If-None-Match");
      if (ifNoneMatch === etag) {
        return new Response(null, { status: 304, headers: cacheHeaders });
      }
    }

    // Resolve to the cached proxy (transcoding on miss) only after the 404/304
    // shortcuts above — the source's own mtime+size already salts the etag,
    // so a 304 never needs to await a transcode at all.
    let servedPath = keptForOldPage?.path ?? file;
    let servedContentType = keptForOldPage?.contentType ?? contentType;
    if (proxyVariant !== undefined) {
      const sourceProbe = proxyBox && mediaCodecProbeCache.get(file);
      try {
        // A cached copy settles before any timer; a transcode never holds one of
        // the browser's few connections to this host. 202 until the copy lands.
        if (c.req.query(PREVIEW_PROXY_RETRY_PARAM) !== undefined) {
          await retryProxyCopy(project.dir, file, proxyVariant, proxyBox, sourceProbe);
        }
        const urgency = parseProxyPriorityHeader(c.req.header(PREVIEW_PROXY_PRIORITY_HEADER));
        servedPath = await resolveProxy(project.dir, file, proxyVariant, proxyBox, {
          ...urgency,
          ...(sourceProbe && { sourceProbe }),
          waitMs: 0,
        });
      } catch (err) {
        if (err instanceof ProxyWaitTimeoutError) {
          const progress = await proxyCopyProgress(
            project.dir,
            file,
            proxyVariant,
            proxyBox,
            sourceProbe,
          );
          return c.text("media proxy is being made", 202, {
            "Retry-After": progress === undefined ? String(PROXY_PENDING_RETRY_AFTER_SECONDS) : "1",
            "Cache-Control": "no-store",
            ...(progress !== undefined && { [PREVIEW_PROXY_PROGRESS_HEADER]: progress.toFixed(3) }),
            ...(rev !== undefined && {
              [PREVIEW_PROXY_REV_HEADER]: rev === fileStatStamp(stat) ? "current" : "stale",
            }),
          });
        }
        if (err instanceof ProxyCapacityError) {
          return c.text(err.message, 503, { "Retry-After": "5" });
        }
        if (isProjectRootMissing(err)) throw err;
        const message = copyFailureWithoutPaths(err);
        if (OUT_OF_SPACE.test(message)) c.header(PREVIEW_PROXY_ERROR_HEADER, "disk_full");
        return c.text(message, 502);
      }
      // After the wait, not at the eligibility gate: one count per served proxy shares
      // a unit with `prewarmsRequested`; a 304, a 202 or a failure serves none.
      recordProxyRequest();
      servedContentType = PROXY_VARIANT_CONFIG[proxyVariant].contentType;
      if (address && rev === fileStatStamp(stat))
        rememberGivenCopy(address, { rev, path: servedPath, contentType: servedContentType });
    }

    // Text is small and keeps its utf-8 round trip in memory. Binary media
    // streams only the requested window: Chrome refills a playing <video> or
    // <audio> with a fresh Range request every few hundred milliseconds, and a
    // 1KB slice of a multi-hundred-MB source must not readFileSync the whole
    // file on each one. The full read also blocked the event loop, so every
    // other Studio request (SSE, saves, the voice track) waited behind it.
    const textBuffer = isText ? Buffer.from(await readFile(file, "utf-8"), "utf-8") : null;
    const heldBuffer =
      textBuffer ??
      (contentType === "image/png" ? stripSdrPngColourTags(await readFile(file)) : null);
    const totalSize = heldBuffer ? heldBuffer.length : (await statFile(servedPath)).size;
    const bodyFor = (start: number, end: number): BodyInit =>
      heldBuffer
        ? new Uint8Array(heldBuffer.subarray(start, end + 1))
        : responseBody(serveWhileOpen(servedPath, createReadStream(servedPath, { start, end })));

    // Support byte-range requests so browsers can seek audio/video elements.
    const rangeHeader = c.req.header("Range");
    const match = rangeHeader ? /bytes=(\d+)-(\d*)/.exec(rangeHeader) : null;
    if (match) {
      const start = parseInt(match[1]!, 10);
      const end = match[2]
        ? parseInt(match[2], 10)
        : openRangeEnd(start, totalSize - 1, servedContentType);
      const safeEnd = Math.min(end, totalSize - 1);
      if (start > safeEnd) {
        return new Response(null, {
          status: 416,
          headers: { ...cacheHeaders, "Content-Range": `bytes */${totalSize}` },
        });
      }
      return new Response(bodyFor(start, safeEnd), {
        status: 206,
        headers: {
          ...cacheHeaders,
          "Content-Type": servedContentType,
          "Content-Range": `bytes ${start}-${safeEnd}/${totalSize}`,
          "Accept-Ranges": "bytes",
          "Content-Length": String(safeEnd - start + 1),
        },
      });
    }

    return new Response(totalSize > 0 ? bodyFor(0, totalSize - 1) : null, {
      headers: {
        ...cacheHeaders,
        "Content-Type": servedContentType,
        "Accept-Ranges": "bytes",
        "Content-Length": String(totalSize),
      },
    });
  });
}
