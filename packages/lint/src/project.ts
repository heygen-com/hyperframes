export { shouldBlockRender } from "./shouldBlockRender.js";
import { buildLintContext } from "./context.js";
import { createHash } from "node:crypto";
import { parse as parseJs } from "acorn";
import { simple as walkJs } from "acorn-walk";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { projectIgnore } from "./projectIgnore.js";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { isNonRelativeUrl, rewriteAssetPath } from "@hyperframes/parsers/asset-paths";
import {
  bareOrQuotedCssUrlMatches,
  maskImageUrlMatches,
  type ScanMatch,
} from "@hyperframes/parsers/css-url-scans";
import {
  compositionOriginSeconds,
  cutToHostSlots,
  MEDIA_START_BASIS_ATTR,
  resolveMediaStartSeconds,
  type HostSlot,
} from "@hyperframes/parsers/media-timing";
import { parseNumeric } from "@hyperframes/parsers/composition-contract";
import {
  resolveReferencedDuration,
  resolveReferencedStart,
  type RefResolverDoc,
  type RefResolverEl,
} from "@hyperframes/parsers/reference-resolver";
import {
  createSubCompositionCheck,
  templateContent,
} from "@hyperframes/parsers/sub-composition-validity";
import { htmlReadUnlikeBrowserFinding, parseLintHtml } from "./readableHtml.js";
import postcss from "postcss";
import { parseCss } from "@hyperframes/parsers/postcss";
import {
  cleanAssetUrl,
  collectSubCompositionMounts,
  isRemoteOrInlineUrl,
  isUnresolvedAssetPlaceholder,
  isWithinProjectRoot,
  localAbsoluteAssetFile,
  maskNonScannableRanges,
  resolveCompositionSrc,
  resolveExistingLocalAsset,
  resolveLocalAssetCandidates,
  resolveProjectRelativeSrc,
  srcOnAnotherNetworkRoot,
  readTextFile,
  projectAssetExists,
} from "@hyperframes/parsers/asset-resolution";
import { encodeUrlPath } from "@hyperframes/parsers";
import { NARRATION_FILE, NARRATION_LINE_ATTR } from "@hyperframes/parsers/narration";
import {
  collectLocalVideoCandidates,
  lintHevcPreviewCodec,
  lintVideoMediaStartPastEof,
} from "./hevcPreviewLint.js";
import { lintHyperframeHtml } from "./hyperframeLinter.js";
import { readLinkedProjectFile } from "./linkedFile.js";
import { MAX_EXPANDED_COMPOSITION_BYTES } from "./sizeLimits.js";
import { isPrivateFileUnder, isStudioPrivatePath } from "@hyperframes/parsers/private-path";
import { collectGoogleFontFamilies, extractFontFaceFamilies } from "./rules/fonts.js";
import { lintProjectShaderScripts } from "./projectShaders.js";
import { lintProjectNarration } from "./projectNarration.js";
import type {
  HyperframeLintFinding,
  HyperframeLintResult,
  HyperframeLinterOptions,
} from "./types.js";
import type { ParsableDocumentLike } from "@hyperframes/parsers/sub-composition-validity";
import {
  isAudibleVideo,
  isAudibleVideoTag,
  mediaSrcOf,
  mediaSrcTagRe,
  spansOverlapBeyondRounding,
  executableScriptType,
  isLibraryBuild,
} from "./utils";

/** Adapts `parseLintHtml` to the `checkSubCompositionUsability` contract. */
function parseSubCompHtml(html: string): ParsableDocumentLike {
  return parseLintHtml(html).document as unknown as ParsableDocumentLike;
}

/** The file a source was read from, as per-file findings carry it. */
const sourceFile = (projectDir: string, compSrcPath?: string) =>
  resolve(projectDir, compSrcPath ?? "index.html");

type LintDocument = ReturnType<typeof parseLintHtml>["document"];

interface HtmlSource {
  document?: LintDocument;
  html: string;
  compSrcPath?: string;
}

interface CssSource {
  content: string;
  rootRelativePath?: string;
}

/** Linkedom keeps template contents in a DocumentFragment that is not part of
 * the document query tree. Lint rules must still see shell styles and links
 * inside templates, so walk each template's content recursively without
 * falling back to regex parsing. */
function querySelectorAllIncludingTemplates(root: ParentNode, selector: string): Element[] {
  const matches: Element[] = [...root.querySelectorAll(selector)];
  for (const template of root.querySelectorAll("template")) {
    const content = templateContent(template);
    if (content) matches.push(...querySelectorAllIncludingTemplates(content, selector));
  }
  return matches;
}

export interface ProjectLintResult {
  results: Array<{ file: string; result: HyperframeLintResult; contentHash: string }>;
  totalErrors: number;
  totalWarnings: number;
  totalInfos: number;
  unmountedCompositions?: string[];
}

/** The one line a run prints when it left unmounted compositions out. */
export function unmountedNotice(count: number): string {
  const skipped =
    count === 1 ? "1 file in compositions/ is" : `${count} files in compositions/ are`;
  return `${skipped} not mounted from index.html, so not checked; --include-unmounted adds them.`;
}

export interface ProjectLintOptions {
  includeMounted?: boolean;
  includeUnmounted?: boolean;
}

/**
 * Short content digest of a linted file. Callers use it to tell "the author
 * edited this file and the finding survived" (an iteration that did not
 * converge) from "the same file was linted twice" (no attempt was made).
 * Truncated because it is only ever compared against the previous run's digest
 * for the same file, never used as a security boundary.
 */
function contentDigest(html: string): string {
  return createHash("sha256").update(html).digest("hex").slice(0, 16);
}

const AUDIO_EXTENSIONS = new Set([".mp3", ".wav", ".aac", ".ogg", ".m4a", ".flac", ".opus"]);

function isLocalStylesheetHref(href: string): boolean {
  return !!href && !/^(https?:|data:|blob:|\/\/)/i.test(href);
}

function staysInsideProjectRoot(href: string): boolean {
  return !href.startsWith("/") && !href.split("/").includes("..");
}

const STYLESHEET_EXTENSIONS = new Set([".css"]);
const SCRIPT_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);
const IMPORT_MAP_EXTENSIONS = new Set([".json", ".importmap"]);
const hasExtension = (path: string, kinds: ReadonlySet<string>) =>
  kinds.has(extname(path).toLowerCase());

type LinkedFileKind = "stylesheet" | "script";

/**
 * Reads the stylesheets and scripts one file links: each file once under any of its names, and no more
 * in all than one bundle may hold. A file past that is listed in `overLimit` instead of read.
 */
function linkedFileReader(projectDir: string) {
  const seen = new Set<string>();
  const overLimit: Array<{ href: string; kind: LinkedFileKind }> = [];
  let room = MAX_EXPANDED_COMPOSITION_BYTES;
  const read = (path: string, href: string, kind: LinkedFileKind, maxFileBytes = Infinity) => {
    let file: string;
    let bytes: number;
    try {
      file = realpathSync(path);
      bytes = statSync(file).size;
    } catch {
      return null;
    }
    if (seen.has(file)) return null;
    seen.add(file);
    if (bytes > maxFileBytes) return null;
    if (bytes > room) {
      overLimit.push({ href, kind });
      return null;
    }
    const linked = readLinkedProjectFile(projectDir, path);
    if (linked.kind !== "file") return null;
    room -= bytes;
    return linked.text;
  };
  return { read, overLimit };
}

type LinkedFileReader = ReturnType<typeof linkedFileReader>;

function collectLocalStylesheets(
  projectDir: string,
  document: ParentNode,
  compSrcPath?: string,
  reader: LinkedFileReader = linkedFileReader(projectDir),
): Array<{ href: string; content: string; rootRelativePath: string }> {
  const styles: Array<{ href: string; content: string; rootRelativePath: string }> = [];
  for (const link of querySelectorAllIncludingTemplates(document, "link")) {
    const rel = link.getAttribute("rel") ?? "";
    if (!rel.split(/\s+/).some((part) => part.toLowerCase() === "stylesheet")) continue;
    const href = link.getAttribute("href") ?? "";
    if (!isLocalStylesheetHref(href)) continue;
    const besideFile = compSrcPath ? join(dirname(compSrcPath), href) : href;
    const stylesheet =
      resolveExistingLocalAsset(projectDir, besideFile) ??
      (compSrcPath && staysInsideProjectRoot(href)
        ? resolveExistingLocalAsset(projectDir, href)
        : null);
    if (!stylesheet || !hasExtension(stylesheet.resolved, STYLESHEET_EXTENSIONS)) continue;
    const content = reader.read(stylesheet.resolved, href, "stylesheet");
    if (content === null) continue;
    styles.push({ href, content, rootRelativePath: stylesheet.rootRelativePath });
  }
  return styles;
}

function collectExternalStyles(
  projectDir: string,
  document: LintDocument,
  compSrcPath: string | undefined,
  reader: LinkedFileReader,
): NonNullable<HyperframeLinterOptions["externalStyles"]> {
  const styles: NonNullable<HyperframeLinterOptions["externalStyles"]> = [];
  for (const { href, content, rootRelativePath } of collectLocalStylesheets(
    projectDir,
    document,
    compSrcPath,
    reader,
  )) {
    styles.push({ href, content, file: join(projectDir, rootRelativePath), rootRelativePath });
  }
  return styles;
}

const MAX_EXTERNAL_SCRIPT_BYTES = 1_000_000;

export function linkedSources(
  projectDir: string,
  html: string,
  compSrcPath?: string,
): Pick<
  HyperframeLinterOptions,
  "externalStyles" | "externalScripts" | "scriptsOutsideProjectUnread" | "linkedFilesOverLimit"
> {
  return readLinkedSources(projectDir, html, compSrcPath, parseLintHtml(html).document);
}

function readLinkedSources(
  projectDir: string,
  html: string,
  compSrcPath: string | undefined,
  document: LintDocument,
) {
  const reader = linkedFileReader(projectDir);
  return {
    externalStyles: collectExternalStyles(projectDir, document, compSrcPath, reader),
    ...collectExternalScripts(projectDir, html, document, compSrcPath, reader),
    ...(reader.overLimit.length > 0 && { linkedFilesOverLimit: reader.overLimit }),
  };
}

function leavesProject(projectDir: string, path: string): boolean {
  return !isNonRelativeUrl(path) && !isWithinProjectRoot(projectDir, resolve(projectDir, path));
}

function parseScriptAst(source: string) {
  for (const sourceType of ["module", "script"] as const) {
    try {
      return parseJs(source, { ecmaVersion: "latest", sourceType });
    } catch {
      continue;
    }
  }
  return null;
}

function collectLocalModuleSpecifiers(source: string): string[] {
  if (!/\b(?:import|export)\b/.test(source)) return [];
  const ast = parseScriptAst(source);
  if (!ast) return [];
  const specs: string[] = [];
  const pushLiteral = (node: unknown) => {
    const lit = node as { type?: string; value?: unknown } | null | undefined;
    if (lit?.type === "Literal" && typeof lit.value === "string") specs.push(lit.value);
  };
  walkJs(ast, {
    ImportDeclaration: (node) => pushLiteral(node.source),
    ExportNamedDeclaration: (node) => pushLiteral(node.source),
    ExportAllDeclaration: (node) => pushLiteral(node.source),
    ImportExpression: (node) => pushLiteral(node.source),
  });
  return specs;
}

function resolveProjectScript(
  projectDir: string,
  src: string,
  fromPath: string | undefined,
  allowRootFallback: boolean,
) {
  const path = src.split(/[?#]/)[0] ?? src;
  const besideFile = fromPath && !path.startsWith("/") ? join(dirname(fromPath), path) : path;
  const resolved =
    resolveExistingLocalAsset(projectDir, besideFile) ??
    (allowRootFallback && fromPath && staysInsideProjectRoot(path)
      ? resolveExistingLocalAsset(projectDir, path)
      : null);
  return {
    resolved,
    escapes: !resolved && leavesProject(projectDir, isAbsolute(path) ? path : besideFile),
  };
}

function collectExternalScripts(
  projectDir: string,
  html: string,
  document: LintDocument,
  compSrcPath: string | undefined,
  reader: LinkedFileReader,
): Pick<HyperframeLinterOptions, "externalScripts" | "scriptsOutsideProjectUnread"> {
  const scripts: NonNullable<HyperframeLinterOptions["externalScripts"]> = [];
  const scriptsOutsideProjectUnread: string[] = [];
  const visited = new Map<string, (typeof scripts)[number]>();
  const moduleQueue: Array<{ content: string; fromPath: string | undefined; inactive: boolean }> =
    [];
  const template = document.querySelector("template");
  const root =
    template && buildLintContext(html).unwrappedTemplate ? templateContent(template) : document;
  const active = new Set<Element>(root?.querySelectorAll("script"));

  const loadScript = (
    src: string,
    fromPath: string | undefined,
    attrs: string,
    kinds: ReadonlySet<string>,
    allowRootFallback: boolean,
    inactive: boolean,
  ) => {
    if (!isLocalStylesheetHref(src) || /\.min\.m?js(?:[?#]|$)/i.test(src)) return;
    const { resolved, escapes } = resolveProjectScript(
      projectDir,
      src,
      fromPath,
      allowRootFallback,
    );
    if (!resolved) {
      if (escapes) scriptsOutsideProjectUnread.push(src);
      return;
    }
    if (!hasExtension(resolved.resolved, kinds)) return;
    const previous = visited.get(resolved.resolved);
    if (previous && (inactive || !previous.inactive)) return;
    const source =
      previous?.content ?? reader.read(resolved.resolved, src, "script", MAX_EXTERNAL_SCRIPT_BYTES);
    if (source === null) return;
    const content = isLibraryBuild(basename(resolved.resolved), source) ? "" : source;
    if (previous) {
      previous.inactive = false;
    } else {
      const script = {
        src,
        attrs,
        content,
        inactive,
        file: join(projectDir, resolved.rootRelativePath),
        rootRelativePath: resolved.rootRelativePath,
      };
      visited.set(resolved.resolved, script);
      scripts.push(script);
    }
    if (kinds === SCRIPT_EXTENSIONS) {
      moduleQueue.push({ content, inactive, fromPath: resolved.rootRelativePath });
    }
  };

  for (const element of querySelectorAllIncludingTemplates(document, "script")) {
    const inactive =
      !active.has(element) ||
      !!element.closest("template,noscript,iframe") ||
      !executableScriptType(element.getAttribute("type"));
    const src = element.getAttribute("src");
    if (src === null) {
      const content = element.textContent ?? "";
      if (content.trim()) moduleQueue.push({ content, inactive, fromPath: compSrcPath });
      continue;
    }
    const kinds =
      element.getAttribute("type")?.trim().toLowerCase() === "importmap"
        ? IMPORT_MAP_EXTENSIONS
        : SCRIPT_EXTENSIONS;
    const attrs = Array.from(element.attributes)
      .map(({ name, value }) => `${name}="${value.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`)
      .join(" ");
    loadScript(src, compSrcPath, attrs, kinds, true, inactive);
  }

  for (let i = 0; i < moduleQueue.length; i++) {
    const { content, fromPath, inactive } = moduleQueue[i]!;
    for (const spec of collectLocalModuleSpecifiers(content)) {
      if (!/^(?:\.{1,2}\/|\/)/.test(spec)) continue;
      const escaped = spec.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
      loadScript(
        spec,
        fromPath,
        `type="module" src="${escaped}"`,
        SCRIPT_EXTENSIONS,
        false,
        inactive,
      );
    }
  }
  return { externalScripts: scripts, scriptsOutsideProjectUnread };
}

function collectCssSources(
  projectDir: string,
  document: LintDocument,
  compSrcPath?: string,
): CssSource[] {
  const sources: CssSource[] = [];

  for (const style of querySelectorAllIncludingTemplates(document, "style")) {
    sources.push({ content: style.textContent ?? "" });
  }

  for (const { content, rootRelativePath } of collectLocalStylesheets(
    projectDir,
    document,
    compSrcPath,
  )) {
    sources.push({ content, rootRelativePath });
  }

  for (const element of querySelectorAllIncludingTemplates(document, "[style]")) {
    const style = element.getAttribute("style");
    if (!style) continue;
    sources.push({ content: style });
  }

  return sources;
}

function resolveCssAssetCandidates(
  projectDir: string,
  url: string,
  htmlCompSrcPath?: string,
  cssRootRelativePath?: string,
): string[] {
  if (url.startsWith("/")) return resolveLocalAssetCandidates(projectDir, url);
  if (cssRootRelativePath) {
    return resolveLocalAssetCandidates(projectDir, join(dirname(cssRootRelativePath), url));
  }
  if (htmlCompSrcPath) {
    return resolveLocalAssetCandidates(
      projectDir,
      rewriteAssetPath(htmlCompSrcPath, url, projectAssetExists(projectDir)),
    );
  }
  return resolveLocalAssetCandidates(projectDir, url);
}

const WINDOWS_LONG_PATH_LIMIT = 32_767;
const longerThanAnyPath = (src: string) => src.length > WINDOWS_LONG_PATH_LIMIT;

function mountedSources(projectDir: string, root: HtmlSource) {
  const sources: HtmlSource[] = [root];
  const byPath = new Map<string, string | null>();
  const sceneHtml = new Map<string, string>();
  for (const source of sources) {
    const document = source.document ?? parseLintHtml(source.html).document;
    for (const host of querySelectorAllIncludingTemplates(document, "[data-composition-src]")) {
      const src = host.getAttribute("data-composition-src")?.trim();
      if (!src || longerThanAnyPath(src)) continue;
      if (isUnresolvedAssetPlaceholder(src) || isRemoteOrInlineUrl(src)) continue;
      const path = resolveCompositionSrc(projectDir, src);
      if (!path) continue;
      const existing = byPath.get(path);
      if (existing !== undefined) {
        if (existing !== null) sceneHtml.set(src, existing);
        continue;
      }
      const read = readLinkedProjectFile(projectDir, path);
      byPath.set(path, read.kind === "file" ? read.text : null);
      if (read.kind !== "file") continue;
      sceneHtml.set(src, read.text);
      sources.push({
        html: read.text,
        compSrcPath: relative(resolve(projectDir), path).replace(/\\/g, "/"),
      });
    }
  }
  return { sources, sceneHtml };
}

function declaredProjectFontFamilies(projectDir: string, sources: HtmlSource[]): string[] {
  const families = new Set<string>();
  for (const { html, compSrcPath, document = parseLintHtml(html).document } of sources) {
    const styles = [
      ...querySelectorAllIncludingTemplates(document, "style").map((style) => ({
        content: style.textContent ?? "",
      })),
      ...collectLocalStylesheets(projectDir, document, compSrcPath),
    ];
    for (const family of extractFontFaceFamilies(styles)) families.add(family);
    for (const family of collectGoogleFontFamilies(html, styles)) families.add(family);
  }
  return [...families];
}

export async function lintProject(
  projectDir: string,
  entryFile?: string,
  hostOptions: Pick<HyperframeLinterOptions, "host" | "isSubComposition"> = {},
  { includeUnmounted = false, includeMounted = false }: ProjectLintOptions = {},
): Promise<ProjectLintResult> {
  const indexPath = entryFile ? resolve(entryFile) : resolve(projectDir, "index.html");
  if (entryFile && !isWithinProjectRoot(projectDir, indexPath)) {
    throw new Error(`Explicit lint entry is outside the project directory: ${entryFile}`);
  }
  if (entryFile && isPrivateFileUnder(projectDir, indexPath, isStudioPrivatePath)) {
    throw new Error(`Explicit lint entry is a private project file: ${entryFile}`);
  }
  const rootFile = relative(resolve(projectDir), indexPath).replace(/\\/g, "/") || "index.html";
  const rootCompSrcPath = rootFile === "index.html" ? undefined : rootFile;
  const results: ProjectLintResult["results"] = [];
  let totalErrors = 0;
  let totalWarnings = 0;
  let totalInfos = 0;

  const rootHtml = readTextFile(indexPath);
  const { document } = parseLintHtml(rootHtml);
  const root = { html: rootHtml, compSrcPath: rootCompSrcPath, document };
  const { sources: mounted, sceneHtml } = mountedSources(projectDir, root);
  const mountedPaths = new Set(mounted.map((source) => source.compSrcPath));
  const unmountedCompositions: string[] = [];
  const unmountedSources: HtmlSource[] = [];
  const projectFontFamilies = declaredProjectFontFamilies(projectDir, mounted);
  const rootResult = await lintHyperframeHtml(rootHtml, {
    ...hostOptions,
    filePath: indexPath,
    sceneHtml: hostOptions.isSubComposition ? undefined : sceneHtml,
    compSrcPath: rootFile,
    ...readLinkedSources(projectDir, rootHtml, rootCompSrcPath, document),
    projectFontFamilies,
  });
  results.push({ file: rootFile, result: rootResult, contentHash: contentDigest(rootHtml) });
  totalErrors += rootResult.errorCount;
  totalWarnings += rootResult.warningCount;
  totalInfos += rootResult.infoCount;

  const allHtmlSources: HtmlSource[] = [root];
  const compositionsDir = resolve(projectDir, "compositions");
  if ((!entryFile || includeMounted) && existsSync(compositionsDir)) {
    const ignored = projectIgnore(projectDir);
    const collectHtmlFiles = (dir: string, rel: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const relPath = rel ? `${rel}/${entry.name}` : entry.name;
        if (ignored.ignores(`compositions/${relPath}${entry.isDirectory() ? "/" : ""}`)) continue;
        if (isStudioPrivatePath(`compositions/${relPath}`)) continue;
        if (entry.isDirectory()) {
          // Registry components are source snippets, not independently mounted
          // sub-compositions. Linting every installed template here makes an
          // unused component fail the assembled project check.
          if (!rel && entry.name === "components") continue;
          out.push(...collectHtmlFiles(join(dir, entry.name), relPath));
        } else if (entry.isFile() && entry.name.endsWith(".html") && !entry.name.startsWith("._")) {
          out.push(relPath);
        }
      }
      return out;
    };
    const files = collectHtmlFiles(compositionsDir, "").sort();
    for (const file of files) {
      const filePath = join(compositionsDir, file);
      if (filePath === indexPath) continue;
      const compSrcPath = `compositions/${file}`;
      if (!includeUnmounted && hostOptions.isSubComposition && !mountedPaths.has(compSrcPath))
        continue;
      const html = readTextFile(filePath);
      if (!includeUnmounted && !mountedPaths.has(compSrcPath)) {
        unmountedSources.push({ html, compSrcPath });
        if (!isSnippetFragment(html)) unmountedCompositions.push(compSrcPath);
        continue;
      }
      allHtmlSources.push({ html, compSrcPath });
      // Mountable fragments (figma component imports, registry snippets) are
      // not standalone compositions — composition-root rules don't apply.
      // Anchored to the file's ROOT element so a real composition that merely
      // inlines snippet markup (or mentions the token in text) is still linted.
      if (isSnippetFragment(html)) continue;
      const result = await lintHyperframeHtml(html, {
        ...hostOptions,
        filePath,
        isSubComposition: true,
        compSrcPath,
        ...linkedSources(projectDir, html, compSrcPath),
        projectFontFamilies,
      });
      results.push({
        file: `compositions/${file}`,
        result,
        contentHash: contentDigest(html),
      });
      totalErrors += result.errorCount;
      totalWarnings += result.warningCount;
      totalInfos += result.infoCount;
    }
  }

  const projectFindings = [
    ...lintProjectShaderScripts(projectDir, allHtmlSources),
    ...lintProjectAudioFiles(projectDir, allHtmlSources),
    ...lintAudioSrcNotFound(projectDir, allHtmlSources),
    ...lintMissingLocalAsset(projectDir, allHtmlSources),
    ...lintTextureMaskAssetNotFound(projectDir, allHtmlSources),
    ...lintLinkedStylesheetAssets(projectDir, allHtmlSources),
    ...(!entryFile ? lintMultipleRootCompositions(projectDir) : []),
    ...(!entryFile
      ? lintBlankRootWithStandaloneComposition(document, [...allHtmlSources, ...unmountedSources])
      : []),
    ...lintDuplicateAudioTracks(projectDir, document),
    ...lintNarration(projectDir, indexPath, document, allHtmlSources),
    ...lintMissingOrEmptySubComposition(projectDir, rootHtml),
    ...(await lintVideoMediaStartPastEof(projectDir, allHtmlSources)),
    ...(await lintHevcPreviewCodec(collectLocalVideoCandidates(projectDir, allHtmlSources))),
  ];
  for (const finding of projectFindings) {
    const ownFile = finding.file && resolve(projectDir, finding.file);
    const owner =
      results.find((entry) => resolve(projectDir, entry.file) === ownFile)?.result ?? rootResult;
    owner.findings.push(finding);
    if (finding.severity === "error") {
      owner.errorCount++;
      owner.ok = false;
      totalErrors++;
    } else if (finding.severity === "warning") {
      owner.warningCount++;
      totalWarnings++;
    } else {
      owner.infoCount++;
      totalInfos++;
    }
  }

  return { results, totalErrors, totalWarnings, totalInfos, unmountedCompositions };
}

function lintBlankRootWithStandaloneComposition(
  rootDocument: LintDocument,
  htmlSources: HtmlSource[],
): HyperframeLintFinding[] {
  const root = rootDocument.querySelector("body [data-composition-id]");
  // A no-media scaffold has no rendered descendants and can silently mask an authored file below.
  // A scaffold that retained its A-roll <video>/<audio> is visibly non-blank, so this rule leaves it
  // alone even when another composition is unmounted.
  if (!root || root.querySelector("*:not(script):not(style):not(link):not(meta):not(template)")) {
    return [];
  }

  const standaloneCandidates: string[] = [];
  for (const source of htmlSources) {
    if (!source.compSrcPath) continue;
    const { document } = parseLintHtml(source.html);
    const composition = document.querySelector("body [data-composition-id]");
    if (!composition) continue;
    const authoredTimedContent = Array.from(
      composition.querySelectorAll(
        ".clip, [data-start], [data-end], video, audio, img, svg, canvas",
      ),
    ).some((element) => !element.hasAttribute("data-composition-src"));
    if (authoredTimedContent) standaloneCandidates.push(source.compSrcPath);
  }

  if (standaloneCandidates.length === 0) return [];
  return [
    {
      code: "blank_root_with_standalone_composition",
      severity: "error",
      message: `The default index.html composition has no renderable content, but ${standaloneCandidates.join(", ")} contains a standalone timed composition. Default check, snapshot, preview, render, and publish commands open index.html, so they will capture or publish only its background.`,
      fixHint:
        `Move the authored composition into index.html, or mount it from index.html with data-composition-src and the sub-composition <template> contract. ` +
        `If the separate file is intentional, render the one you want with --composition <file>.`,
      suggestedComposition: standaloneCandidates[0],
    },
  ];
}

function lintProjectAudioFiles(
  projectDir: string,
  htmlSources: HtmlSource[],
): HyperframeLintFinding[] {
  const findings: HyperframeLintFinding[] = [];

  let audioFiles: string[];
  try {
    audioFiles = readdirSync(projectDir).filter((f) =>
      AUDIO_EXTENSIONS.has(extname(f).toLowerCase()),
    );
  } catch {
    return findings;
  }

  if (audioFiles.length === 0) return findings;

  const hasAudioElement = htmlSources.some(({ html }) => /<audio\b/i.test(html));
  const hasAudibleVideo = htmlSources.some(({ html }) =>
    (html.match(/<video\b[^>]*>/gi) ?? []).some(isAudibleVideoTag),
  );

  if (!hasAudioElement && !hasAudibleVideo) {
    findings.push({
      code: "audio_file_without_element",
      severity: "warning",
      message: `Found audio file(s) in project (${audioFiles.join(", ")}) but no <audio> element in any composition. The rendered video will be silent.`,
      fixHint:
        'Add an <audio id="my-audio" src="' +
        audioFiles[0] +
        '" data-start="0" data-duration="__DURATION__" data-track-index="0" data-volume="1"></audio> element inside the composition root. Replace __DURATION__ with the audio length in seconds.',
    });
  }

  return findings;
}

/** The src that loads a project file whose own name holds `#` or `?`, which a URL cuts the name at; null when the raw
 * src names no such file. */
function urlSafeSrcOf(projectDir: string, rootRelative: string): string | null {
  if (!/[?#]/.test(rootRelative)) return null;
  const literal = resolve(projectDir, rootRelative.replace(/^\//, ""));
  if (!existsSync(literal)) return null;
  return encodeUrlPath(rootRelative);
}

const urlSafeHint = (safe: string) =>
  `The file exists, but a "#" or "?" in a src ends the file name there. Write the src as "${safe}".`;

function lintAudioSrcNotFound(
  projectDir: string,
  htmlSources: HtmlSource[],
): HyperframeLintFinding[] {
  const findings: HyperframeLintFinding[] = [];

  const audioSrcRe = mediaSrcTagRe("audio");

  const missingByFile = new Map<string, Set<string>>();
  const urlSafe = new Map<string, string>();
  for (const { html, compSrcPath } of htmlSources) {
    const scannable = maskNonScannableRanges(html);
    let match: RegExpExecArray | null;
    while ((match = audioSrcRe.exec(scannable)) !== null) {
      const src = mediaSrcOf(match);
      if (/^(https?:|data:|blob:)/i.test(src)) continue;
      if (isUnresolvedAssetPlaceholder(src)) continue;
      const rootRelative = compSrcPath
        ? rewriteAssetPath(compSrcPath, src, projectAssetExists(projectDir))
        : src;
      if (srcOnAnotherNetworkRoot(projectDir, rootRelative)) continue;
      if (!existsSync(resolveProjectRelativeSrc(rootRelative, projectDir))) {
        const safe = urlSafeSrcOf(projectDir, rootRelative);
        if (safe) urlSafe.set(src, safe);
        const file = sourceFile(projectDir, compSrcPath);
        missingByFile.set(file, (missingByFile.get(file) ?? new Set()).add(src));
      }
    }
  }

  for (const [file, srcs] of missingByFile) {
    const unique = [...srcs];
    findings.push({
      code: "audio_src_not_found",
      severity: "error",
      file,
      message: `<audio> element references file(s) not found in the project: ${unique.join(", ")}. The rendered video will be silent.`,
      fixHint:
        unique.length === 1 && urlSafe.has(unique[0]!)
          ? urlSafeHint(urlSafe.get(unique[0]!)!)
          : unique.length === 1
            ? `Add the file "${unique[0]}" to the project directory, or update the src attribute to point to an existing file.`
            : `Add the missing files to the project directory, or update the src attributes to point to existing files.`,
    });
  }

  return findings;
}

// fallow-ignore-next-line complexity
function lintMissingLocalAsset(
  projectDir: string,
  htmlSources: HtmlSource[],
): HyperframeLintFinding[] {
  const findings: HyperframeLintFinding[] = [];

  const localAssetSrcRe = mediaSrcTagRe("video|img|source");

  const missingByTag = new Map<
    string,
    { file: string; tagName: string; byResolved: Map<string, string> }
  >();
  const urlSafe = new Map<string, string>();

  for (const { html, compSrcPath } of htmlSources) {
    const scannable = maskNonScannableRanges(html);
    const re = new RegExp(localAssetSrcRe.source, localAssetSrcRe.flags);
    let match: RegExpExecArray | null;
    while ((match = re.exec(scannable)) !== null) {
      const tagName = (match[1] ?? "").toLowerCase();
      const rawSrc = mediaSrcOf(match);
      // Placeholder check runs on the RAW value: cleanAssetUrl() splits on ?/# and would chop inside a ${...} token.
      if (isUnresolvedAssetPlaceholder(rawSrc)) continue;
      const src = cleanAssetUrl(rawSrc);
      if (!src) continue;
      if (isRemoteOrInlineUrl(src)) continue;
      const rootRelative = compSrcPath
        ? rewriteAssetPath(compSrcPath, src, projectAssetExists(projectDir))
        : src;
      const resolvedAsset = resolveExistingLocalAsset(projectDir, rootRelative);
      if (resolvedAsset || localAbsoluteAssetFile(projectDir, rootRelative)) continue;

      const rawRoot = rawSrc.trim();
      const safe = urlSafeSrcOf(
        projectDir,
        compSrcPath
          ? rewriteAssetPath(compSrcPath, rawRoot, projectAssetExists(projectDir))
          : rawRoot,
      );
      if (safe) urlSafe.set(src, safe);
      const resolvedKey = resolve(projectDir, rootRelative);
      const file = sourceFile(projectDir, compSrcPath);
      const bucketKey = `${file}\0${tagName}`;
      let bucket = missingByTag.get(bucketKey);
      if (!bucket) {
        bucket = { file, tagName, byResolved: new Map<string, string>() };
        missingByTag.set(bucketKey, bucket);
      }
      if (!bucket.byResolved.has(resolvedKey)) bucket.byResolved.set(resolvedKey, src);
    }
  }

  for (const { file, tagName, byResolved } of missingByTag.values()) {
    const unique = [...byResolved.values()];
    findings.push({
      code: "missing_local_asset",
      severity: "error",
      file,
      message:
        `<${tagName}> element references local file(s) not found in the project: ${unique.join(", ")}. ` +
        "The renderer will silently skip these and produce a video with missing visuals.",
      fixHint:
        unique.length === 1 && urlSafe.has(unique[0]!)
          ? urlSafeHint(urlSafe.get(unique[0]!)!)
          : unique.length === 1
            ? `Add "${unique[0]}" to the project directory, or update the src attribute to point to an existing file. ` +
              "Common cause: captured asset filenames are unreliable (heygen-logo.svg often contains Google, nvidia-logo.svg may contain Autodesk, etc.). " +
              "Open the contact sheets and verify the file actually exists at this path before referencing it."
            : "Add the missing files to the project directory, or update the src attributes to point to existing files. " +
              "Captured asset filenames are unreliable. Verify against capture/contact-sheets/ and capture/extracted/asset-descriptions.md.",
    });
  }

  return findings;
}

type CssUrlMatch = ScanMatch<[string | undefined, string | undefined, string | undefined]>;

function localCssUrl({ parts: match }: CssUrlMatch): string | undefined {
  const rawUrl = match[1] ?? match[2] ?? match[3] ?? "";
  // Placeholder check runs on the RAW value: cleanAssetUrl() splits on ?/# and would chop inside a ${...} token.
  if (isUnresolvedAssetPlaceholder(rawUrl)) return undefined;
  const url = cleanAssetUrl(rawUrl);
  return url && !isRemoteOrInlineUrl(url) ? url : undefined;
}

function lintTextureMaskAssetNotFound(
  projectDir: string,
  htmlSources: HtmlSource[],
): HyperframeLintFinding[] {
  const missingByFile = new Map<string, Set<string>>();

  for (const { html, compSrcPath, document = parseLintHtml(html).document } of htmlSources) {
    const file = sourceFile(projectDir, compSrcPath);
    for (const cssSource of collectCssSources(projectDir, document, compSrcPath)) {
      let matches: CssUrlMatch[] = [];
      try {
        parseCss(cssSource.content).walkDecls(/^(?:-webkit-)?mask-image$/i, (declaration) => {
          matches.push(...bareOrQuotedCssUrlMatches(declaration.value));
        });
      } catch (error) {
        if (!(error instanceof postcss.CssSyntaxError)) throw error;
        matches = [...maskImageUrlMatches(cssSource.content)];
      }
      for (const match of matches) {
        const url = localCssUrl(match);
        if (!url) continue;

        const candidates = resolveCssAssetCandidates(
          projectDir,
          url,
          compSrcPath,
          cssSource.rootRelativePath,
        );
        if (candidates.some(existsSync)) continue;
        const inPageCss = !cssSource.rootRelativePath;
        if (inPageCss && localAbsoluteAssetFile(projectDir, url)) continue;
        missingByFile.set(file, (missingByFile.get(file) ?? new Set()).add(url));
      }
    }
  }

  return [...missingByFile].map(([file, found]): HyperframeLintFinding => {
    const urls = [...found];
    return {
      code: "texture_mask_asset_not_found",
      severity: "error",
      file,
      message: `CSS mask-image references file(s) not found in the project: ${urls.join(", ")}.`,
      fixHint:
        urls.length === 1
          ? `Add "${urls[0]}" to the project, or update the mask-image URL to point to an existing texture mask.`
          : "Add the missing texture mask files to the project, or update the mask-image URLs to point to existing files.",
    };
  });
}

function nearestAncestorMatch(projectDir: string, cssRootRelativePath: string, url: string) {
  const root = resolve(projectDir);
  for (let dir = resolve(root, dirname(cssRootRelativePath), ".."); ; dir = dirname(dir)) {
    if (!isWithinProjectRoot(projectDir, dir)) return null;
    if (resolveLocalAssetCandidates(projectDir, relative(root, join(dir, url))).some(existsSync)) {
      return relative(dirname(resolve(root, cssRootRelativePath)), join(dir, url)).replace(
        /\\/g,
        "/",
      );
    }
    if (dir === root) return null;
  }
}

function lintLinkedStylesheetAssets(
  projectDir: string,
  htmlSources: HtmlSource[],
): HyperframeLintFinding[] {
  const seen = new Set<string>();
  const findings: HyperframeLintFinding[] = [];
  for (const { html, compSrcPath, document = parseLintHtml(html).document } of htmlSources) {
    for (const { content, rootRelativePath } of collectLocalStylesheets(
      projectDir,
      document,
      compSrcPath,
    )) {
      let root: postcss.Root;
      try {
        root = parseCss(content);
      } catch (error) {
        if (!(error instanceof postcss.CssSyntaxError)) throw error;
        continue;
      }
      root.walkDecls((declaration) => {
        if (/^(?:-webkit-)?mask-image$/i.test(declaration.prop)) return;
        for (const match of bareOrQuotedCssUrlMatches(declaration.value)) {
          const url = localCssUrl(match);
          if (!url || url.startsWith("/")) continue;
          if (
            resolveCssAssetCandidates(projectDir, url, undefined, rootRelativePath).some(existsSync)
          )
            continue;
          const key = `${rootRelativePath}\0${url}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const found = nearestAncestorMatch(projectDir, rootRelativePath, url);
          findings.push({
            code: "missing_stylesheet_asset",
            severity: "warning",
            file: join(projectDir, rootRelativePath),
            message:
              `${rootRelativePath} references url(${url}), which is not found beside the stylesheet ` +
              `(looked in ${dirname(rootRelativePath)}/). The browser resolves url() from the stylesheet, so the file will 404.`,
            fixHint: found
              ? `A file exists at "${found}" relative to the stylesheet. Change the url() to that path.`
              : `Add "${url}" beside the stylesheet, or point the url() at an existing file.`,
          });
        }
      });
    }
  }
  return findings;
}

const PAGES_OPENED_BESIDE_INDEX = new Set(["caption-skin.html", "podcast-lanes.html"]);

function lintMultipleRootCompositions(projectDir: string): HyperframeLintFinding[] {
  const findings: HyperframeLintFinding[] = [];
  try {
    const rootHtmlFiles = readdirSync(projectDir).filter(
      (file) => file.endsWith(".html") && !file.startsWith("._"),
    );
    const rootCompositions: string[] = [];
    for (const file of rootHtmlFiles) {
      if (PAGES_OPENED_BESIDE_INDEX.has(file)) continue;
      const content = readTextFile(join(projectDir, file));
      if (/data-composition-id/i.test(content)) {
        rootCompositions.push(file);
      }
    }
    if (rootCompositions.length > 1) {
      findings.push({
        code: "multiple_root_compositions",
        severity: "error",
        message: `Multiple root-level HTML files with data-composition-id: ${rootCompositions.join(", ")}. The runtime may discover both as entry points, causing duplicate audio playback.`,
        fixHint:
          "A project should have exactly one root index.html with data-composition-id. Remove or rename extra files.",
      });
    }
  } catch {
    /* directory read failed — skip */
  }
  return findings;
}

interface AudioSpan {
  trackIndex: number;
  start: number;
  end: number;
  src: string;
  narrationLine?: string;
}

/** One parsed file: reference starts resolve within it, memoised. */
interface TimingFile {
  doc: RefResolverDoc;
  starts: Map<RefResolverEl, number>;
}

const timingFile = (doc: RefResolverDoc): TimingFile => ({ doc, starts: new Map() });
const localStart = (file: TimingFile, el: Element) =>
  resolveReferencedStart(file.doc, el, file.starts, new Set());
const localDuration = (file: TimingFile, el: Element) =>
  resolveReferencedDuration(file.doc, el, file.starts, new Set());

/** Audible media on the main timeline, walked from the root through the scenes it mounts. */
function collectMainTimelineAudio(
  projectDir: string,
  rootDocument: LintDocument,
  sceneStartsOut?: Map<string, number>,
): AudioSpan[] {
  const spans: AudioSpan[] = [];
  type Placement = { file: TimingFile; origin: number; slots: HostSlot[]; mounting: string[] };
  const mount = (html: string, at: Omit<Placement, "file">) => {
    const { document } = parseLintHtml(html);
    const root = querySelectorAllIncludingTemplates(document, "[data-composition-id]")[0];
    if (root) visit(root, { ...at, file: timingFile(document) });
  };
  const visit = (parent: ParentNode, at: Placement) => {
    for (const el of parent.children) {
      const content = templateContent(el);
      if (content) {
        visit(content, at);
        continue;
      }
      const span = audioSpanOf(el, at.file, at.origin, at.slots);
      if (span) spans.push(span);
      const scope = nestedScopeOf(el, at.file, at.origin, at.slots);
      if (!scope) {
        visit(el, at);
        continue;
      }
      const inner = { ...at, ...scope };
      const src = el.getAttribute("data-composition-src")?.trim();
      const file = src && !isUnresolvedAssetPlaceholder(src) && !isRemoteOrInlineUrl(src);
      const filePath = file ? resolveCompositionSrc(projectDir, src) : null;
      if (filePath && !at.mounting.includes(filePath)) {
        if (!sceneStartsOut?.has(filePath)) sceneStartsOut?.set(filePath, inner.origin);
        const read = readLinkedProjectFile(projectDir, filePath);
        if (read.kind === "file")
          mount(read.text, { ...inner, mounting: [...at.mounting, filePath] });
      }
      visit(el, inner);
    }
  };
  visit(rootDocument, { file: timingFile(rootDocument), origin: 0, slots: [], mounting: [] });
  return spans;
}

/** A composition or scene host: its children's local t=0 sits at the host's start, cut to its window. */
function nestedScopeOf(
  el: Element,
  file: TimingFile,
  origin: number,
  slots: HostSlot[],
): { origin: number; slots: HostSlot[] } | null {
  if (!el.hasAttribute("data-composition-id") && !el.hasAttribute("data-composition-src")) {
    return null;
  }
  const start = origin + localStart(file, el);
  const duration = localDuration(file, el);
  const window = duration === null ? [] : [{ start, end: start + duration }];
  return { origin: compositionOriginSeconds(start, el), slots: [...slots, ...window] };
}

function audioSpanOf(
  el: Element,
  file: TimingFile,
  origin: number,
  slots: HostSlot[],
): AudioSpan | null {
  const tag = el.tagName.toLowerCase();
  if (tag !== "audio" && !(tag === "video" && isAudibleVideo((name) => el.getAttribute(name)))) {
    return null;
  }
  const trackStr = el.getAttribute("data-track-index");
  if (!trackStr || !el.hasAttribute("data-start")) return null;
  const start = resolveMediaStartSeconds({
    authoredStart: parseNumeric(el.getAttribute("data-start")),
    hostStart: origin,
    hasAutoStart: el.hasAttribute("data-hf-auto-start"),
    basis: el.getAttribute(MEDIA_START_BASIS_ATTR),
    ordinaryStart: () => origin + localStart(file, el),
  });
  const duration = parseNumeric(el.getAttribute("data-duration")) ?? localDuration(file, el);
  const kept = cutToHostSlots({ start, end: start + (duration ?? Infinity) }, slots);
  if (kept.end <= kept.start) return null;
  const narrationLine = el.getAttribute(NARRATION_LINE_ATTR)?.trim();
  return {
    trackIndex: parseInt(trackStr, 10),
    ...kept,
    src: el.getAttribute("src") || "unknown",
    ...(narrationLine ? { narrationLine } : {}),
  };
}

function lintNarration(
  projectDir: string,
  indexPath: string,
  rootDocument: LintDocument,
  sources: HtmlSource[],
): HyperframeLintFinding[] {
  if (!existsSync(join(projectDir, NARRATION_FILE))) return [];
  const origins = new Map<string, number>([[indexPath, 0]]);
  const clips = collectMainTimelineAudio(projectDir, rootDocument, origins);
  const originOf = (compSrcPath: string | undefined) => {
    const file = compSrcPath ? resolveCompositionSrc(projectDir, compSrcPath) : indexPath;
    return file ? (origins.get(file) ?? null) : null;
  };
  return lintProjectNarration(projectDir, sources, clips, originOf);
}

const formatSeconds = (t: number) => (Number.isFinite(t) ? String(Number(t.toFixed(2))) : "end");

function lintDuplicateAudioTracks(
  projectDir: string,
  rootDocument: LintDocument,
): HyperframeLintFinding[] {
  const findings: HyperframeLintFinding[] = [];
  const tracks = collectMainTimelineAudio(projectDir, rootDocument);
  for (let i = 0; i < tracks.length; i++) {
    for (let j = i + 1; j < tracks.length; j++) {
      const a = tracks[i]!;
      const b = tracks[j]!;
      if (a.trackIndex !== b.trackIndex) continue;
      if (spansOverlapBeyondRounding(a.start, a.end, b.start, b.end)) {
        findings.push({
          code: "duplicate_audio_track",
          severity: "warning",
          message: `Audible clips overlap on Studio track ${a.trackIndex}: ${a.src} at ${formatSeconds(a.start)}-${formatSeconds(a.end)}s and ${b.src} at ${formatSeconds(b.start)}-${formatSeconds(b.end)}s. Both play at once whatever their track (the render mixes every audible clip; data-track-index only picks the Studio lane), and Studio draws them over each other in that lane.`,
          fixHint:
            "If both should sound (a whoosh into a hit), give one its own data-track-index; the mix does not change. If one is a leftover duplicate, remove it or move it so the windows do not overlap.",
        });
      }
    }
  }
  return findings;
}

/**
 * Error if a `data-composition-src` reference points at a file that is
 * missing, empty, or does not parse to usable HTML. This is the #1 render
 * failure bucket in production telemetry: a scene-authoring step (an AI
 * agent, most commonly) writes the reference before — or without ever —
 * writing valid content into the scene file.
 *
 * The render pre-flight check (`assertSubCompositionsUsable` in
 * `packages/producer/src/services/htmlCompiler.ts`) now aborts the render
 * loudly and immediately when this happens, rather than silently dropping
 * the scene — so catching it here, before the render even starts, means the
 * failure surfaces at lint/validate time with the same message instead of
 * only at render time.
 *
 * Only follows files actually reachable via `data-composition-src` starting
 * from the root composition — mirroring the reachability semantics of
 * `assertSubCompositionsUsable`. A raw filesystem walk of every `.html`
 * under `compositions/` would flag orphaned/unreferenced files that the
 * renderer never visits, producing false-positive lint/validate failures on
 * projects that actually render fine. Lint, render, and the inliner must
 * never disagree about whether a given file would actually render
 * something.
 */
function lintMissingOrEmptySubComposition(
  projectDir: string,
  rootHtml: string,
): HyperframeLintFinding[] {
  // Dedup by src path — the same reference can appear from nested sub-comps.
  const checked = new Map<string, { srcPath: string; problem: string; folder?: true }>();
  const checks = new Map<
    string,
    { check: ReturnType<typeof createSubCompositionCheck>; unvisited?: string }
  >();

  // fallow-ignore-next-line complexity
  const walk = (html: string): void => {
    // Shared scanner — see collectSubCompositionMounts for why this must be a
    // text scan rather than a DOM query (template content is inert).
    for (const { srcPath, hostId } of collectSubCompositionMounts(html)) {
      if (longerThanAnyPath(srcPath)) {
        const shown = `${srcPath.slice(0, 80)}…`;
        checked.set(shown, { srcPath: shown, problem: "it is longer than any file path can be" });
        continue;
      }
      // data-composition-src is always written root-relative (even from a
      // nested sub-composition) — matches the resolution the renderer uses
      // in packages/producer/src/services/htmlCompiler.ts (parseSubCompositions
      // / assertSubCompositionsUsable).
      const filePath = resolveCompositionSrc(projectDir, srcPath);
      if (filePath === null) {
        if (!checked.has(srcPath)) {
          checked.set(srcPath, { srcPath, problem: "it is outside the project folder" });
        }
        continue;
      }

      let file = checks.get(filePath);
      if (!file) {
        const read = readLinkedProjectFile(projectDir, filePath);
        if (read.kind === "missing") {
          if (!checked.has(srcPath)) {
            checked.set(srcPath, { srcPath, problem: "the file does not exist" });
          }
          continue;
        }
        if (read.kind === "folder") {
          if (!checked.has(srcPath)) {
            checked.set(srcPath, {
              srcPath,
              problem: "it is a folder, not an HTML file",
              folder: true,
            });
          }
          continue;
        }

        const fileHtml = read.text;
        const refusal = htmlReadUnlikeBrowserFinding(fileHtml);
        const check = refusal
          ? () => ({
              ok: false,
              detail: `the parser refuses it. ${refusal.message.replace(/\.$/, "")}`,
            })
          : createSubCompositionCheck(fileHtml, parseSubCompHtml);
        file = { check, unvisited: fileHtml };
        checks.set(filePath, file);
      }
      const validity = file.check(hostId);
      if (!validity.ok) {
        if (!checked.has(srcPath)) {
          checked.set(srcPath, {
            srcPath,
            problem: validity.detail ?? "the file is empty or could not be parsed",
          });
        }
        continue;
      }
      if (file.unvisited) {
        const nested = file.unvisited;
        delete file.unvisited;
        walk(nested);
      }
    }
  };

  walk(rootHtml);

  const findings: HyperframeLintFinding[] = [];
  for (const { srcPath, problem, folder } of checked.values()) {
    findings.push({
      code: "missing_or_empty_sub_composition",
      severity: "error",
      message: `data-composition-src references "${srcPath}", but ${problem}.`,
      fixHint: folder
        ? `Point data-composition-src at the HTML file inside the folder, such as "${srcPath}/index.html".`
        : `Fix this before rendering: the render pre-flight rejects unusable sub-compositions. ` +
          `Write valid HTML into "${srcPath}". It needs a <template> or <body> containing an element with ` +
          `data-composition-id, data-width, and data-height. Preview/studio still tolerates and skips the ` +
          "scene while you author it. If a scene-authoring step is still running, wait for it to finish " +
          "before referencing the file, or re-run the step that generates it.",
    });
  }

  return findings;
}

/** True when the file's first element carries data-hf-snippet — i.e. the file
 * IS a mountable fragment, not a composition that merely contains one. */
function isSnippetFragment(html: string): boolean {
  const firstTag = html.match(/<[a-zA-Z][^>]*>/);
  if (!firstTag) return false;
  return /\bdata-hf-snippet\b/.test(firstTag[0]);
}
