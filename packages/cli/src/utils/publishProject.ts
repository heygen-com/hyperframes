import { envProxyEnabled } from "@hyperframes/core/env-proxy";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  type Dirent,
  readdirSync,
  readFileSync,
  type Stats,
  statSync,
} from "node:fs";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import { queryIncludingTemplates } from "@hyperframes/parsers/sub-composition-validity";
import AdmZip from "adm-zip";
import ignore, { type Ignore } from "ignore";
import { projectIgnore } from "@hyperframes/lint";
import { isNonRelativeUrl, isPathInside, rewriteSrcsetUrls, terminalText } from "@hyperframes/core";
import { cssUrlMatches, replaceMatches } from "@hyperframes/parsers/css-url-scans";
import { decodeUrlPathVariants, encodeUrlPath } from "@hyperframes/parsers";
import { buildAuthHeaders } from "../auth/client.js";
import { tryResolveCredential } from "../auth/index.js";
import { isAuthError } from "../auth/errors.js";
import { envCredentialVar, isTokenExpired, type ResolvedCredential } from "../auth/resolver.js";
import { refreshIfNeeded } from "../cloud/auth.js";
import { PERSONAL_SPACE, writeProjectLink } from "./projectLink.js";
import {
  isHiddenProjectFile,
  isPrivateCompositionFile,
  isPrivateOutsideFile,
  linksOutside,
  linksToPrivateOutsideFile,
  receivedFiles,
  type ReceivedFiles,
} from "./privateProjectFile.js";
import {
  INCLUDE_OUTSIDE_FILES_HINT,
  leftOutReference,
  leftOutWarning,
  type LeftOutReason,
  type OnLeftOut,
  type OnOutsideFile,
  outsideFileReference,
  type UnreadableCause,
} from "./leftOutReference.js";
import { blankLocation } from "./mediaLocation.js";
import { isCopiedOutsideFileType, isUploadedOutsideFileType } from "./outsideFileType.js";
import {
  collectSubCompositionSrcs,
  decodeTextHonoringBom,
  resolveCompositionSrc,
} from "@hyperframes/parsers/asset-resolution";
import {
  isUnresolvedAssetPath,
  projectAssetExists,
  namesAnotherNetworkRoot,
} from "@hyperframes/parsers/asset-resolution";

const IGNORED_DIRS = new Set([".git", "node_modules", "dist", ".next", "coverage"]);
const IGNORED_FILES = new Set([".DS_Store", "Thumbs.db"]);
const AGENT_INSTRUCTION_FILES = ["/AGENTS.md", "/CLAUDE.md", "/GEMINI.md"];

function publishIgnore(projectDir: string): Ignore {
  return ignore().add(AGENT_INSTRUCTION_FILES).add(projectIgnore(projectDir));
}
const PUBLISH_CONTENT_TYPE = "application/zip";
const PUBLISH_METADATA_TIMEOUT_MS = 30_000;
const PUBLISH_UPLOAD_MIN_TIMEOUT_MS = 120_000;
const PUBLISH_TRANSPORT_ATTEMPTS = 2;
const PUBLISH_RETRY_DELAY_MS = 200;
// Conservative floor — most connections are faster, but this prevents
// premature aborts on slow/unstable networks (hotel wifi, tethering).
const PUBLISH_UPLOAD_BYTES_PER_SECOND = 500_000;

export interface PublishArchiveResult {
  buffer: Buffer;
  fileCount: number;
}

export interface PublishedArchive extends PublishArchiveResult {
  /** Media that could not be read to its end and may still carry a location. */
  locationUnread: string[];
}

export interface PublishedProjectResponse {
  projectId: string;
  title: string;
  fileCount: number;
  url: string;
  claimToken: string;
  /** True when the project is owned by the authenticated publisher (created-and-owned or updated in place). */
  claimed: boolean;
}

interface StagedUploadResponse {
  uploadUrl: string;
  uploadKey: string;
  contentType: string;
  uploadHeaders: Record<string, string>;
  expiresInSeconds: number;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function dataRecord(payload: unknown): JsonRecord | null {
  if (!isRecord(payload) || !isRecord(payload["data"])) return null;
  return payload["data"];
}

function stringField(record: JsonRecord, key: string): string | null {
  const value = record[key];
  return typeof value === "string" ? value : null;
}

function parsePublishedProjectResponse(payload: unknown): PublishedProjectResponse | null {
  const data = dataRecord(payload);
  if (!data) return null;
  const projectId = stringField(data, "project_id");
  const title = stringField(data, "title");
  const url = stringField(data, "url");
  const claimToken = stringField(data, "claim_token") ?? "";
  const claimed = data["claimed"] === true;
  const fileCount = data["file_count"];
  if (!projectId || !title || !url || typeof fileCount !== "number") {
    return null;
  }
  // Anonymous publishes must return a claim token; owned (claimed) ones need none.
  if (!claimed && !claimToken) {
    return null;
  }
  return {
    projectId,
    title,
    fileCount,
    url,
    claimToken,
    claimed,
  };
}

function parseStagedUploadResponse(
  payload: unknown,
  archiveByteLength: number,
): StagedUploadResponse | null {
  const data = dataRecord(payload);
  if (!data) return null;
  const uploadUrl = stringField(data, "upload_url");
  const uploadKey = stringField(data, "upload_key");
  const contentType = stringField(data, "content_type") || PUBLISH_CONTENT_TYPE;
  if (!uploadUrl || !uploadKey) return null;
  const rawExpires = data["expires_in_seconds"];
  const expiresInSeconds = typeof rawExpires === "number" && rawExpires > 0 ? rawExpires : 1800;
  return {
    uploadUrl,
    uploadKey,
    contentType,
    uploadHeaders: getUploadHeaders(data, uploadUrl, contentType, archiveByteLength),
    expiresInSeconds,
  };
}

function getUploadHeaders(
  data: JsonRecord,
  uploadUrl: string,
  contentType: string,
  archiveByteLength: number,
): Record<string, string> {
  const headers: Record<string, string> = {};
  const uploadHeaders = data["upload_headers"];
  if (isRecord(uploadHeaders)) {
    for (const [key, value] of Object.entries(uploadHeaders)) {
      if (typeof value === "string" && key.trim()) {
        headers[key] = value;
      }
    }
  }

  setHeaderIfAbsent(headers, "content-type", contentType);
  const signedHeaders =
    new URL(uploadUrl).searchParams.get("X-Amz-SignedHeaders")?.split(";") ?? [];
  if (signedHeaders.includes("x-amz-server-side-encryption")) {
    setHeaderIfAbsent(headers, "x-amz-server-side-encryption", "AES256");
  }
  if (signedHeaders.includes("content-length")) {
    setHeaderIfAbsent(headers, "content-length", String(archiveByteLength));
  }
  return headers;
}

function setHeaderIfAbsent(headers: Record<string, string>, name: string, value: string): void {
  if (!Object.keys(headers).some((key) => key.toLowerCase() === name)) headers[name] = value;
}

async function readJson(response: Response): Promise<unknown> {
  return response
    .clone()
    .json()
    .catch(() => null);
}

class CredentialRejectedError extends Error {}

async function metadataRequestError(response: Response, fallback: string): Promise<Error> {
  const message = await readErrorMessage(response, fallback);
  return response.status === 401 ? new CredentialRejectedError(message) : new Error(message);
}

const LOGIN_EXPIRED = "Your login expired. Run hyperframes auth login, then publish again.";
const LOGIN_REQUIRED = "Publishing needs an account. Run hyperframes auth login to publish.";
const LOGIN_CHANGED = "Your login changed during publish. Run publish again.";
function rejectedCredentialMessage(credential: ResolvedCredential): string {
  const envVar = envCredentialVar(credential.source);
  return envVar ? `${envVar} was rejected. Fix or unset it, then publish again.` : LOGIN_EXPIRED;
}

/** Resolves the credential, or refreshes `checked` (a credential already resolved) without re-resolving. */
export async function resolvePublishCredential(
  checked?: ResolvedCredential | null,
): Promise<ResolvedCredential | null> {
  try {
    const credential = checked === undefined ? await tryResolveCredential() : checked;
    if (!credential) return null;
    // A checked login can expire during a long proxy bake; refresh it rather than fall back to an API key.
    const expired =
      credential.type === "oauth" && isTokenExpired(credential.expires_at, new Date());
    if (expired && !credential.refresh_token) throw new Error(LOGIN_EXPIRED);
    return await refreshIfNeeded(expired ? { ...credential, refreshable: true } : credential, {
      envFallback: checked === undefined,
    });
  } catch (error) {
    if (isAuthError(error) && (error.code === "REFRESH_FAILED" || error.code === "LOGIN_EXPIRED")) {
      throw new Error(LOGIN_EXPIRED);
    }
    if (isAuthError(error) && error.code === "LOGIN_CHANGED") throw new Error(LOGIN_CHANGED);
    throw error;
  }
}

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    const payload = await readJson(response);
    if (isRecord(payload) && typeof payload["message"] === "string") {
      return payload["message"];
    }
  }

  if (response.status === 403 && response.headers.get("cf-mitigated") === "challenge") {
    return "Publish upload was blocked before reaching HyperFrames. Please retry after staged uploads are available.";
  }

  const text = await response.text().catch(() => "");
  return text.trim() ? `${fallback}: ${text.trim().slice(0, 180)}` : fallback;
}

function systemErrorMetadata(value: unknown): string[] {
  if (!isRecord(value)) return [];
  const metadata: string[] = [];
  if (typeof value["code"] === "string") metadata.push(value["code"]);
  if (typeof value["syscall"] === "string") metadata.push(`syscall=${value["syscall"]}`);
  if (typeof value["errno"] === "string" || typeof value["errno"] === "number") {
    metadata.push(`errno=${value["errno"]}`);
  }
  return metadata;
}

function redactUrlQuery(message: string): string {
  return message.replace(/(https?:\/\/[^\s?]+)\?[^\s]+/gu, "$1?[redacted]");
}

function proxySupportHint(): string {
  const proxyConfigured = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"].some((key) =>
    Boolean(process.env[key]?.trim()),
  );
  if (!proxyConfigured || envProxyEnabled()) return "";
  return (
    ". Proxy variables are set but ignored by Node fetch; if this network requires them, retry with " +
    "NODE_USE_ENV_PROXY=1 (Node 22.21+)"
  );
}

function describeFetchFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error ? error.cause : undefined;
  const causeMessage = cause instanceof Error ? cause.message : "";
  const metadata = [...systemErrorMetadata(cause), ...systemErrorMetadata(error)].filter(
    (value, index, all) => all.indexOf(value) === index,
  );
  const distinctCauseMessage = causeMessage && causeMessage !== message ? causeMessage : "";
  const detail = [metadata.join(", "), distinctCauseMessage].filter(Boolean).join(": ");
  return `${redactUrlQuery(message)}${detail ? ` (${redactUrlQuery(detail)})` : ""}${proxySupportHint()}`;
}

function isRequestTimeout(error: unknown): boolean {
  return (
    error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

function waitBeforePublishRetry(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, PUBLISH_RETRY_DELAY_MS));
}

async function fetchForPublish(
  input: string,
  createInit: () => RequestInit,
  failureStage: string,
  attempts = 1,
): Promise<Response> {
  if (attempts < 1) throw new RangeError("Publish fetch attempts must be at least 1");
  let lastError: unknown;
  let attemptsMade = 0;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    attemptsMade = attempt;
    try {
      return await fetch(input, createInit());
    } catch (error) {
      lastError = error;
      if (isRequestTimeout(error) || attempt === attempts) break;
      await waitBeforePublishRetry();
    }
  }
  const attemptDetail = attemptsMade > 1 ? ` after ${attemptsMade} attempts` : "";
  throw new Error(`${failureStage}${attemptDetail}: ${describeFetchFailure(lastError)}`, {
    cause: lastError instanceof Error ? lastError : undefined,
  });
}

export function uploadTimeoutMs(byteLength: number): number {
  return Math.max(
    PUBLISH_UPLOAD_MIN_TIMEOUT_MS,
    Math.ceil((byteLength / PUBLISH_UPLOAD_BYTES_PER_SECOND) * 1000),
  );
}

// Names the walk skips whole; a file the film names is judged by referencedFileLeftOut instead. A POSIX name
// holding a backslash is one: its key would read it as "/" and climb out (Windows names never hold one).
// Anything a `.hyperframesignore` negation should be able to override (dot-prefixed paths too; see
// projectIgnore) must go through the ignore matcher instead of short-circuiting here.
function shouldIgnoreSegment(segment: string): boolean {
  return IGNORED_DIRS.has(segment) || IGNORED_FILES.has(segment) || segment.includes("\\");
}

const UNREADABLE_CODES = new Map<string, UnreadableCause>([
  ["EBUSY", "locked"],
  ["EPERM", "denied"],
  ["EACCES", "denied"],
  ["ENOENT", "missing"],
  ["ELOOP", "missing"],
  ["EIO", "drive"],
  ["UNKNOWN", "drive"],
]);

const UNREADABLE_WORDS: Record<UnreadableCause, string> = {
  locked: "another app has it open",
  denied: "this computer does not allow reading it",
  missing: "it was deleted or is a link to a file that is gone",
  drive: "its drive could not read it",
};

/** A read the file system refused for one file, as its cause; any other error is thrown. */
function readOrCause<T>(
  read: () => T,
): { ok: true; value: T } | { ok: false; cause: UnreadableCause } {
  try {
    return { ok: true, value: read() };
  } catch (error) {
    const cause = UNREADABLE_CODES.get(String((error as NodeJS.ErrnoException)?.code));
    if (!cause) throw error;
    return { ok: false, cause };
  }
}

/** The project's own folder must list; a folder inside it that will not is noted in `unreadable`. */
function listFolder(
  rootDir: string,
  dir: string,
  unreadable: Map<string, UnreadableCause>,
): Dirent[] {
  if (dir === rootDir) return readdirSync(dir, { withFileTypes: true });
  const listed = readOrCause(() => readdirSync(dir, { withFileTypes: true }));
  if (listed.ok) return listed.value;
  unreadable.set(archiveKey(relative(rootDir, dir).replaceAll("\\", "/")), listed.cause);
  return [];
}

function collectProjectFiles(
  rootDir: string,
  currentDir: string,
  paths: string[],
  matcher: Ignore,
  unreadable: Map<string, UnreadableCause>,
): void {
  for (const entry of listFolder(rootDir, currentDir, unreadable)) {
    if (shouldIgnoreSegment(entry.name)) continue;
    const absolutePath = join(currentDir, entry.name);
    const relativePath = relative(rootDir, absolutePath).replaceAll("\\", "/");
    if (!relativePath) continue;

    if (entry.isDirectory()) {
      if (matcher.ignores(`${relativePath}/`)) continue;
      collectProjectFiles(rootDir, absolutePath, paths, matcher, unreadable);
      continue;
    }

    if (matcher.ignores(relativePath)) continue;
    const stat = readOrCause(() => statSync(absolutePath));
    if (!stat.ok) unreadable.set(archiveKey(relativePath), stat.cause);
    else if (stat.value.isFile()) paths.push(relativePath);
  }
}

/** Why `rel`, or a folder it is in, could not be read; null when it could. */
function unreadableAt(
  unreadable: ReadonlyMap<string, UnreadableCause>,
  rel: string,
): UnreadableCause | null {
  for (let at = rel; at; at = at.includes("/") ? at.slice(0, at.lastIndexOf("/")) : "") {
    const cause = unreadable.get(at);
    if (cause) return cause;
  }
  return null;
}

/** The page the video starts from must be read; any other unreadable path is listed as left out. */
function reportUnreadable(
  absProjectDir: string,
  unreadable: ReadonlyMap<string, UnreadableCause>,
  entry: string,
  onLeftOut: OnLeftOut | undefined,
): void {
  for (const page of new Set([entry, "index.html"])) {
    const cause = unreadable.get(page);
    if (cause) throw new Error(`${page} could not be read because ${UNREADABLE_WORDS[cause]}.`);
  }
  for (const [path, cause] of unreadable) {
    const warning = `${path} could not be read because ${UNREADABLE_WORDS[cause]}; it was left out of the upload.`;
    onLeftOut?.(terminalText(warning), {
      ...leftOutReference(absProjectDir, path, path, join(absProjectDir, path), "unreadable"),
      cause,
    });
  }
}

export const EXT_ASSETS_PREFIX = "_ext";

/** Files whose text a reference rewrite or scan reads; they are always staged in memory. */
export const TEXT_FILE_EXTS = /\.(html?|css|m?js|cjs|json|svg|xml|txt)$/i;

/** A large non-text project file left on disk; `size` and `mtimeMs` detect an edit after staging. */
export interface DiskFile {
  absPath: string;
  size: number;
  mtimeMs: number;
}

export type StagedFile = Buffer | DiskFile;

export function stagedSize(file: StagedFile): number {
  return Buffer.isBuffer(file) ? file.byteLength : file.size;
}

export function assertSame(file: DiskFile, now: Stats | undefined): void {
  if (now?.size !== file.size || now.mtimeMs !== file.mtimeMs) {
    throw new Error(`${file.absPath} changed on disk while it was being prepared. Run it again.`);
  }
}

export function assertUnchanged(file: DiskFile): void {
  assertSame(file, statSync(file.absPath, { throwIfNoEntry: false }));
}

/** Reads through one descriptor, so `check` (run before and after) sees the stat of the bytes returned. */
export function readChecked(path: string, check: (stat: Stats) => void): Buffer {
  const fd = openSync(path, "r");
  try {
    check(fstatSync(fd));
    const bytes = readFileSync(fd);
    check(fstatSync(fd));
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/** The staged bytes; a file left on disk is read now and must not have changed since staging. */
export function readStaged(file: StagedFile): Buffer {
  if (Buffer.isBuffer(file)) return file;
  return readChecked(file.absPath, (stat) => assertSame(file, stat));
}

function stageFile(absPath: string, onDiskMinBytes: number): StagedFile {
  const fd = openSync(absPath, "r");
  try {
    const { size, mtimeMs } = fstatSync(fd);
    if (size < onDiskMinBytes || TEXT_FILE_EXTS.test(absPath)) return readFileSync(fd);
    return { absPath, size, mtimeMs };
  } finally {
    closeSync(fd);
  }
}

interface ExternalAssetContext {
  absProjectDir: string;
  fileContents: Map<string, StagedFile>;
  onDiskMinBytes: number;
  externalMap: Map<string, string>;
  leftOut: Set<string>;
  notApproved: Set<string>;
  onLeftOut?: OnLeftOut;
  onOutsideFile?: OnOutsideFile;
  received: ReceivedFiles;
  walkedLeftOut: ReadonlySet<string>;
  unreadable: Map<string, UnreadableCause>;
  filmPages: Set<string> | null;
}

function addExternalAsset(
  ctx: ExternalAssetContext,
  absPath: string,
  entryPath: string,
  rawPath: string,
): string | null {
  const existing = ctx.externalMap.get(absPath);
  if (existing) return existing;
  const reference = outsideFileReference(ctx.absProjectDir, entryPath, rawPath, absPath);
  if (ctx.notApproved.has(absPath) || ctx.onOutsideFile?.(reference) === false) {
    ctx.notApproved.add(absPath);
    leaveOut(ctx, entryPath, rawPath, absPath, "not_approved");
    return null;
  }

  const rel = relative(ctx.absProjectDir, absPath).replaceAll("\\", "/");
  const stripped = rel.replace(/^(?:\.\.\/)+/, "");
  let archivePath = archiveKey(`${EXT_ASSETS_PREFIX}/${stripped}`);

  const onDisk = projectAssetExists(ctx.absProjectDir);
  const occupied = (key: string) => ctx.fileContents.has(key) || onDisk(key);
  if (occupied(archivePath)) {
    const ext = posix.extname(archivePath);
    const base = archivePath.slice(0, archivePath.length - ext.length);
    let i = 2;
    while (occupied(`${base}_${i}${ext}`)) i++;
    archivePath = `${base}_${i}${ext}`;
  }

  const staged = readOrCause(() => stageFile(absPath, ctx.onDiskMinBytes));
  if (!staged.ok) {
    leaveUnreadable(ctx, entryPath, rawPath, absPath, staged.cause);
    return null;
  }
  ctx.fileContents.set(archivePath, staged.value);
  ctx.externalMap.set(absPath, archivePath);
  return archivePath;
}

function staysOut(ctx: ExternalAssetContext, rel: string): boolean {
  return !rel || ctx.fileContents.has(rel) || ctx.walkedLeftOut.has(rel);
}

const loadableReference = (absProjectDir: string, absPath: string): boolean =>
  isCopiedOutsideFileType(absPath) || !isHiddenProjectFile(absProjectDir, absPath);

function referencedFileLeftOut(
  ctx: ExternalAssetContext,
  entryPath: string,
  rel: string,
  absPath: string,
): LeftOutReason | null {
  if (linksToPrivateOutsideFile(ctx.absProjectDir, absPath)) return "blocklisted";
  if (isPrivateCompositionFile(ctx.absProjectDir, absPath)) return "private";
  if (linksOutside(ctx.absProjectDir, absPath) && ctx.received(entryPath)) return "received";
  if (!loadableReference(ctx.absProjectDir, absPath)) return "private";
  if (!linkOutsideApproved(ctx.absProjectDir, rel, absPath, ctx.onOutsideFile))
    return "not_approved";
  return null;
}

/** Whether a project file may be uploaded as far as where it links goes: false when it links outside, unapproved. */
function linkOutsideApproved(
  absProjectDir: string,
  file: string,
  absPath: string,
  onOutsideFile: OnOutsideFile | undefined,
): boolean {
  if (!onOutsideFile || !linksOutside(absProjectDir, absPath)) return true;
  return onOutsideFile(outsideFileReference(absProjectDir, file, file, absPath)) !== false;
}

function includeCandidateOnDisk(
  ctx: ExternalAssetContext,
  entryPath: string,
  rawPath: string,
  absPath: string,
): boolean {
  const rel = archiveKey(relative(ctx.absProjectDir, absPath).replaceAll("\\", "/"));
  if (staysOutOrUnreadable(ctx, entryPath, rawPath, absPath, rel)) return true;
  if (!existsSync(absPath)) return isPrivateCompositionFile(ctx.absProjectDir, absPath);
  if (!statSync(absPath).isFile()) return true;
  const reason = referencedFileLeftOut(ctx, entryPath, rel, absPath);
  if (reason) leaveOut(ctx, entryPath, rawPath, absPath, reason);
  else stageReferenced(ctx, entryPath, rawPath, absPath, rel);
  return true;
}

/** Ships a referenced in-project file the ignore rules skipped, from its folder or the root; false if absent. */
function includeReferencedProjectFile(
  ctx: ExternalAssetContext,
  resolvedPath: string,
  name: string,
  rawPath: string,
  requireOnDisk: boolean,
  entryPath: string,
): boolean {
  const candidates = [resolvedPath, resolve(ctx.absProjectDir, name)].filter((absPath) =>
    isPathInside(absPath, ctx.absProjectDir),
  );
  if (candidates.some((absPath) => includeCandidateOnDisk(ctx, entryPath, rawPath, absPath)))
    return true;
  if (!requireOnDisk) return false;
  throw new Error(`The composition references "${rawPath}", which is not in the project folder.`);
}

/** References with no fallback: on a page the video plays, a missing file here cannot render. */
const HARD_REFERENCES = new Set(["video[src]", "audio[src]", "img[src]", "video[poster]"]);

const relativeToProject = (ctx: ExternalAssetContext, absPath: string) =>
  encodeUrlPath(relative(ctx.absProjectDir, absPath).replaceAll("\\", "/"));

const UNCHECKED_NOTE =
  " The project has too many folders to search them all for received-files records, so every file counts as received.";

function strictNote(received: ReceivedFiles, reason: LeftOutReason): string {
  if (reason !== "received") return "";
  if (received.unchecked) return UNCHECKED_NOTE;
  if (received.gone === undefined) return "";
  return terminalText(
    ` ${received.gone} is listed as received but is gone, so every page, stylesheet, script and SVG counts as received. To clear this, put the file back, or take its line out of .hyperframes/received-files.json once you know where its content went.`,
  );
}

function leaveOut(
  ctx: ExternalAssetContext,
  entryPath: string,
  rawPath: string,
  absPath: string,
  reason: LeftOutReason = "blocklisted",
): void {
  const warning = `${leftOutWarning(entryPath, rawPath, reason)}${strictNote(ctx.received, reason)}`;
  if (ctx.leftOut.has(warning)) return;
  ctx.leftOut.add(warning);
  ctx.onLeftOut?.(
    warning,
    leftOutReference(ctx.absProjectDir, entryPath, rawPath, absPath, reason),
  );
}

function staysOutOrUnreadable(
  ctx: ExternalAssetContext,
  entryPath: string,
  rawPath: string,
  absPath: string,
  rel: string,
): boolean {
  const cause = unreadableAt(ctx.unreadable, rel);
  if (!cause) return staysOut(ctx, rel);
  leaveUnreadable(ctx, entryPath, rawPath, absPath, cause);
  return true;
}

function stageReferenced(
  ctx: ExternalAssetContext,
  entryPath: string,
  rawPath: string,
  absPath: string,
  rel: string,
): void {
  const staged = readOrCause(() => stageFile(absPath, ctx.onDiskMinBytes));
  if (staged.ok) return void ctx.fileContents.set(rel, staged.value);
  ctx.unreadable.set(rel, staged.cause);
  leaveUnreadable(ctx, entryPath, rawPath, absPath, staged.cause);
}

/** A file the video's page uses that could not be read: listed with that page, so the person can see it is used. */
function leaveUnreadable(
  ctx: ExternalAssetContext,
  entryPath: string,
  rawPath: string,
  absPath: string,
  cause: UnreadableCause,
): void {
  if (!(ctx.filmPages?.has(entryPath) ?? true)) return;
  const warning = terminalText(
    `${entryPath} uses ${rawPath}, which could not be read because ${UNREADABLE_WORDS[cause]}; it was left out of the upload.`,
  );
  if (ctx.leftOut.has(warning)) return;
  ctx.leftOut.add(warning);
  const reference = leftOutReference(ctx.absProjectDir, entryPath, rawPath, absPath, "unreadable");
  ctx.onLeftOut?.(warning, { ...reference, cause });
}

function leftOnAnotherNetworkRoot(
  ctx: ExternalAssetContext,
  entryPath: string,
  rawPath: string,
  absPath: string,
): boolean {
  if (!namesAnotherNetworkRoot(ctx.absProjectDir, absPath)) return false;
  leaveOut(ctx, entryPath, rawPath, absPath, "network_share");
  return true;
}

function outsideFileLeftOutReason(
  ctx: ExternalAssetContext,
  absPath: string,
): LeftOutReason | null {
  if (isPrivateOutsideFile(ctx.absProjectDir, absPath)) return "blocklisted";
  return isUploadedOutsideFileType(absPath) ? null : "file_type";
}

type TargetOptions = {
  name: string;
  entryPath: string;
  requireOnDisk: boolean;
  filesystemPath: boolean;
};

/** An in-project path's target, or undefined when this spelling is not on disk and the next one should be tried. */
function projectTargetOf(
  ctx: ExternalAssetContext,
  absPath: string,
  rawPath: string,
  { name, entryPath, requireOnDisk, filesystemPath }: TargetOptions,
): string | null | undefined {
  if (!includeReferencedProjectFile(ctx, absPath, name, rawPath, requireOnDisk, entryPath))
    return undefined;
  return filesystemPath ? relativeToProject(ctx, absPath) : null;
}

function archiveTargetOf(
  ctx: ExternalAssetContext,
  absPath: string,
  rawPath: string,
  options: TargetOptions,
): string | null | undefined {
  if (leftOnAnotherNetworkRoot(ctx, options.entryPath, rawPath, absPath)) return null;
  if (isPathInside(absPath, ctx.absProjectDir))
    return projectTargetOf(ctx, absPath, rawPath, options);
  if (ctx.received(options.entryPath)) {
    leaveOut(ctx, options.entryPath, rawPath, absPath, "received");
    return undefined;
  }
  try {
    if (!existsSync(absPath) || !statSync(absPath).isFile()) return undefined;
    const reason = outsideFileLeftOutReason(ctx, absPath);
    if (reason) {
      leaveOut(ctx, options.entryPath, rawPath, absPath, reason);
      return undefined;
    }
  } catch {
    return undefined;
  }
  return externalArchiveTarget(ctx, absPath, options.entryPath, rawPath);
}

function externalArchiveTarget(
  ctx: ExternalAssetContext,
  absPath: string,
  entryPath: string,
  rawPath: string,
): string | undefined {
  const archivePath = addExternalAsset(ctx, absPath, entryPath, rawPath);
  return archivePath === null ? undefined : encodeUrlPath(archivePath);
}

// The ? of a \\?\ device path is part of the path, not a query.
function splitPathSuffix(rawPath: string): [string, string] {
  const cut = rawPath.search(/(?<!^[\\/]{2})[?#]/);
  return cut < 0 ? [rawPath, ""] : [rawPath.slice(0, cut), rawPath.slice(cut)];
}

function tryResolveExternal(
  ctx: ExternalAssetContext,
  rawPath: string,
  referrerAbsDir: string,
  entryPath: string,
  requireOnDisk = false,
): string | null {
  const filesystemPath = isAbsolute(rawPath) && !rawPath.startsWith("//");
  if (isNonRelativeUrl(rawPath) && !filesystemPath) return null;
  const [path, suffix] = splitPathSuffix(rawPath);
  const spellings: [string, string][] = decodeUrlPathVariants(path).map((name) => [name, suffix]);
  if (suffix)
    spellings.push(...decodeUrlPathVariants(rawPath).map((name): [string, string] => [name, ""]));
  for (const [i, [name, after]] of spellings.entries()) {
    const target = archiveTargetOf(ctx, resolve(referrerAbsDir, name), rawPath, {
      name,
      entryPath,
      requireOnDisk: requireOnDisk && i === spellings.length - 1,
      filesystemPath,
    });
    if (target !== undefined) return target && target + after;
  }
  return null;
}

/** Resolves a raw attribute or CSS `url()` value to the archive path or absolute
 * URL it should point at, or `null` to leave it untouched. */
export type HtmlAttributeResolver = (
  rawValue: string,
  referrerAbsDir: string,
  ref?: { attr: string; tag: string; inTemplate: boolean },
) => string | null;

function referenceFrom(entryPath: string, target: string): string {
  if (isNonRelativeUrl(target)) return target;
  const [path, suffix] = splitPathSuffix(target);
  return posix.relative(posix.dirname(entryPath), path) + suffix;
}

export function rewriteCssUrls(
  css: string,
  referrerAbsDir: string,
  entryPath: string,
  resolveTarget: HtmlAttributeResolver,
): { css: string; modified: boolean } {
  let modified = false;
  const rewritten = replaceMatches(css, cssUrlMatches(css), (full, quote, rawUrl) => {
    const target = resolveTarget((rawUrl || "").trim(), referrerAbsDir);
    if (!target) return full;
    modified = true;
    return `url(${quote || ""}${referenceFrom(entryPath, target)}${quote || ""})`;
  });
  return { css: rewritten, modified };
}

interface RewriteHtmlAttributesOptions {
  /** Attributes to inspect (default: src + href, matching the external-asset
   * localization use case below). */
  attrs?: string[];
  /** Narrow by tag only. Linkedom preserves authored attribute casing. */
  selector?: string;
}

// Linkedom preserves the spelling of HTML attributes, so CSS attribute selectors miss mixed-case names.
export function* matchingHtmlAttributes(document: Document, attrs: string[], selector = "*") {
  for (const el of queryIncludingTemplates(document, selector)) {
    for (const name of el.getAttributeNames()) {
      const attr = name.toLowerCase();
      if (attrs.includes(attr)) yield { el, name, attr, value: el.getAttribute(name) ?? "" };
    }
  }
}

/**
 * Walk every element matching `selector` (default: anything with `src`/
 * `href`) and rewrite the given `attrs` whose value `resolveTarget` maps to an
 * archive path. Shared by `localizeHtmlEntry` below (external-asset
 * localization) and `publishProxyBake.ts` (proxy baking only rewrites
 * `<video src>`), so the rewrite mechanics (attribute walk + entry-relative
 * path rewrite) live in one place while each caller supplies its own
 * resolution rule.
 */
export function rewriteHtmlAttributes(
  document: Document,
  referrerAbsDir: string,
  entryPath: string,
  resolveTarget: HtmlAttributeResolver,
  options: RewriteHtmlAttributesOptions = {},
): boolean {
  const attrs = options.attrs ?? ["src", "href"];
  let modified = false;
  for (const { el, name, attr, value } of matchingHtmlAttributes(
    document,
    attrs,
    options.selector,
  )) {
    const val = value.trim();
    if (!val) continue;
    const target = resolveTarget(val, referrerAbsDir, {
      attr,
      tag: el.localName,
      inTemplate: !!el.closest("template"),
    });
    if (!target) continue;
    el.setAttribute(name, referenceFrom(entryPath, target));
    modified = true;
  }
  return modified;
}

export function rewriteStyleBlocks(
  document: Document,
  referrerAbsDir: string,
  entryPath: string,
  resolveTarget: HtmlAttributeResolver,
): boolean {
  let modified = false;
  for (const styleEl of queryIncludingTemplates(document, "style")) {
    const css = styleEl.textContent || "";
    if (!css.includes("url(")) continue;
    const result = rewriteCssUrls(css, referrerAbsDir, entryPath, resolveTarget);
    if (result.modified) {
      styleEl.textContent = result.css;
      modified = true;
    }
  }
  for (const { el, name, value: style } of matchingHtmlAttributes(document, ["style"])) {
    if (!style.includes("url(")) continue;
    const result = rewriteCssUrls(style, referrerAbsDir, entryPath, resolveTarget);
    if (result.modified) {
      el.setAttribute(name, result.css);
      modified = true;
    }
  }
  return modified;
}

export function rewriteHtmlSrcsets(
  document: Document,
  referrerAbsDir: string,
  entryPath: string,
  resolveTarget: HtmlAttributeResolver,
): boolean {
  let modified = false;
  for (const { el, name, value: srcset } of matchingHtmlAttributes(document, ["srcset"])) {
    if (!srcset) continue;
    const rewritten = rewriteSrcsetUrls(srcset, (url) => {
      const target = resolveTarget(url, referrerAbsDir);
      return target ? referenceFrom(entryPath, target) : url;
    });
    if (rewritten === srcset) continue;
    el.setAttribute(name, rewritten);
    modified = true;
  }
  return modified;
}

function localizeHtmlEntry(ctx: ExternalAssetContext, entryPath: string, content: Buffer): void {
  const referrerAbsDir = resolve(ctx.absProjectDir, dirname(entryPath));
  const { document } = parseHTML(content.toString("utf-8"));
  const resolveTarget: HtmlAttributeResolver = (val, dir, ref) =>
    tryResolveExternal(
      ctx,
      val,
      dir,
      entryPath,
      (ctx.filmPages?.has(entryPath) ?? true) &&
        ref !== undefined &&
        // Inert markup can name draft files or placeholders supplied when the scene is mounted.
        !ref.inTemplate &&
        !isUnresolvedAssetPath(val) &&
        HARD_REFERENCES.has(`${ref.tag}[${ref.attr}]`),
    );
  const attrsChanged = rewriteHtmlAttributes(document, referrerAbsDir, entryPath, resolveTarget, {
    attrs: ["src", "href", "poster"],
  });
  const stylesChanged = rewriteStyleBlocks(document, referrerAbsDir, entryPath, resolveTarget);
  const srcsetsChanged = rewriteHtmlSrcsets(document, referrerAbsDir, entryPath, resolveTarget);
  if (attrsChanged || stylesChanged || srcsetsChanged) {
    ctx.fileContents.set(entryPath, Buffer.from(document.toString(), "utf-8"));
  }
}

function localizeCssEntry(ctx: ExternalAssetContext, entryPath: string, content: Buffer): void {
  const referrerAbsDir = resolve(ctx.absProjectDir, dirname(entryPath));
  const css = content.toString("utf-8");
  if (!css.includes("url(")) return;
  const result = rewriteCssUrls(css, referrerAbsDir, entryPath, (val, dir) =>
    tryResolveExternal(ctx, val, dir, entryPath),
  );
  if (result.modified) {
    ctx.fileContents.set(entryPath, Buffer.from(result.css, "utf-8"));
  }
}

/** Staged pages played from `entry`, as the renderer mounts them; null (check every page) when one is not staged. */
function filmPagesOf(
  absProjectDir: string,
  fileContents: Map<string, StagedFile>,
  entry: string,
): Set<string> | null {
  const pages = new Set<string>();
  const queue = [entry];
  for (const page of queue) {
    if (pages.has(page)) continue;
    const file = fileContents.get(page);
    if (!Buffer.isBuffer(file)) return null;
    pages.add(page);
    for (const src of collectSubCompositionSrcs(decodeTextHonoringBom(file))) {
      const absPath = resolveCompositionSrc(absProjectDir, src);
      if (absPath) queue.push(archiveKey(relative(absProjectDir, absPath).replaceAll("\\", "/")));
    }
  }
  return pages;
}

/**
 * Scan HTML and CSS files for asset references that resolve outside the
 * project directory. Copy those files into the archive under `_ext/` and
 * rewrite the references so the published project is self-contained.
 */
export function localizeExternalAssets(
  absProjectDir: string,
  fileContents: Map<string, StagedFile>,
  onDiskMinBytes = Infinity,
  onLeftOut?: OnLeftOut,
  onOutsideFile?: OnOutsideFile,
  entry = "index.html",
  walkedLeftOut: ReadonlySet<string> = new Set(),
  unreadable = new Map<string, UnreadableCause>(),
): number {
  const ctx: ExternalAssetContext = {
    absProjectDir,
    fileContents,
    onDiskMinBytes,
    externalMap: new Map(),
    leftOut: new Set(),
    notApproved: new Set(),
    onLeftOut,
    onOutsideFile,
    received: receivedFiles(absProjectDir),
    walkedLeftOut,
    unreadable,
    filmPages: filmPagesOf(absProjectDir, fileContents, entry),
  };

  for (const [entryPath, content] of fileContents) {
    if (entryPath.startsWith(EXT_ASSETS_PREFIX + "/") || !Buffer.isBuffer(content)) continue;
    if (entryPath.endsWith(".html") || entryPath.endsWith(".htm")) {
      localizeHtmlEntry(ctx, entryPath, content);
    } else if (entryPath.endsWith(".css")) {
      localizeCssEntry(ctx, entryPath, content);
    }
  }

  return ctx.externalMap.size;
}

/**
 * Walk the project dir, read every non-ignored file, and localize external
 * (out-of-project) asset references. Returns the in-memory archive file map —
 * the seam `publish.ts` hooks a proxy-baking transform into (U6) between this
 * and `zipForPublishing` below. `cloud render` packs through `zipPublishFileMap`.
 */
export function buildPublishFileMap(
  projectDir: string,
  onLeftOut?: OnLeftOut,
  onOutsideFile?: OnOutsideFile,
): Map<string, Buffer> {
  return stagePublishFiles(projectDir, Infinity, onLeftOut, onOutsideFile) as Map<string, Buffer>;
}

export const archiveKey = (path: string): string => path.normalize("NFC");

function composeNamesInText(fileContents: Map<string, StagedFile>, filePaths: string[]): void {
  const names = new Map<string, string>();
  for (const segment of filePaths.flatMap((path) => path.split("/"))) {
    const composed = archiveKey(segment);
    if (composed === segment) continue;
    names.set(segment, composed);
    names.set(encodeURIComponent(segment), encodeURIComponent(composed));
  }
  if (names.size === 0) return;
  for (const [key, file] of fileContents) {
    if (!Buffer.isBuffer(file) || !TEXT_FILE_EXTS.test(key)) continue;
    let text = file.toString("utf-8");
    const before = text;
    for (const [from, to] of names) text = text.replaceAll(from, to);
    if (text !== before) fileContents.set(key, Buffer.from(text, "utf-8"));
  }
}

type WalkedLeftOutReason = Exclude<
  LeftOutReason,
  "file_type" | "network_share" | "script" | "unreadable"
>;

const WALKED_LEFT_OUT: Record<WalkedLeftOutReason, string> = {
  private:
    "holds secrets or tool data (an env file, Git data, credentials, agent or editor state, or Studio records)",
  blocklisted: "links to a file outside the project in a private location",
  received: "links to a file outside the project and came in with an imported project",
  not_approved: "links to a file outside the project that was not approved for upload",
};

function walkedFileLeftOut(
  absProjectDir: string,
  filePath: string,
  absPath: string,
  received: (path: string) => boolean,
): WalkedLeftOutReason | null {
  if (linksToPrivateOutsideFile(absProjectDir, absPath)) return "blocklisted";
  if (isPrivateCompositionFile(absProjectDir, absPath)) return "private";
  if (linksOutside(absProjectDir, absPath) && received(filePath)) return "received";
  return null;
}

/**
 * {@link buildPublishFileMap}, but non-text files of `onDiskMinBytes` or more stay on disk.
 * `entry` is the archive key of the page that will render.
 */
export function stagePublishFiles(
  projectDir: string,
  onDiskMinBytes: number,
  onLeftOut?: OnLeftOut,
  onOutsideFile?: OnOutsideFile,
  entry = "index.html",
): Map<string, StagedFile> {
  const absProjectDir = resolve(projectDir);
  const filePaths: string[] = [];
  const unreadable = new Map<string, UnreadableCause>();
  collectProjectFiles(
    absProjectDir,
    absProjectDir,
    filePaths,
    publishIgnore(absProjectDir),
    unreadable,
  );
  if (!filePaths.includes("index.html") && !unreadable.has("index.html")) {
    throw new Error(
      "Project archive must include index.html at the root. Check that .hyperframesignore does not exclude it.",
    );
  }

  const fileContents = new Map<string, StagedFile>();
  const diskPathOf = new Map<string, string>();
  const received = receivedFiles(absProjectDir);
  const walkedLeftOut = new Set<string>();
  for (const filePath of filePaths) {
    const absPath = join(absProjectDir, filePath);
    const reason = walkedFileLeftOut(absProjectDir, filePath, absPath, received);
    if (reason) {
      onLeftOut?.(
        `${filePath} ${WALKED_LEFT_OUT[reason]}; it was left out of the upload.${strictNote(received, reason)}`,
        leftOutReference(absProjectDir, filePath, filePath, absPath, reason),
      );
      walkedLeftOut.add(archiveKey(filePath));
      continue;
    }
    const key = archiveKey(filePath);
    const clash = diskPathOf.get(key);
    if (clash !== undefined) {
      throw new Error(
        `"${clash}" and "${filePath}" have the same name written in two Unicode forms and would overwrite each other in the archive. Rename one of them.`,
      );
    }
    diskPathOf.set(key, filePath);
    if (!linkOutsideApproved(absProjectDir, filePath, absPath, onOutsideFile)) {
      onLeftOut?.(
        `${filePath} ${WALKED_LEFT_OUT.not_approved}; it was left out of the upload. ${INCLUDE_OUTSIDE_FILES_HINT}`,
        leftOutReference(absProjectDir, filePath, filePath, absPath, "not_approved"),
      );
      walkedLeftOut.add(key);
      continue;
    }
    const staged = readOrCause(() => stageFile(absPath, onDiskMinBytes));
    if (staged.ok) fileContents.set(key, staged.value);
    else unreadable.set(key, staged.cause);
  }
  reportUnreadable(absProjectDir, unreadable, entry, onLeftOut);

  composeNamesInText(fileContents, filePaths);
  localizeExternalAssets(
    absProjectDir,
    fileContents,
    onDiskMinBytes,
    onLeftOut,
    onOutsideFile,
    entry,
    walkedLeftOut,
    unreadable,
  );
  return fileContents;
}

/** Zip an in-memory archive file map (from `buildPublishFileMap`, optionally
 * transformed in between, e.g. by proxy baking) into the final archive buffer. */
/**
 * Fixed entry timestamp, so the same files always zip to the same bytes.
 *
 * adm-zip stamps every entry with `new Date()` as it is constructed, and a ZIP
 * timestamp has two-second granularity — so archiving identical content twice
 * produced different bytes whenever the two runs landed either side of a
 * two-second boundary. That makes the archive's digest a function of the clock
 * rather than of its contents, which is the opposite of what a
 * content-addressed artifact needs.
 *
 * Built from local components on purpose: adm-zip's DOS date encoding reads `getFullYear`,
 * `getMonth`, `getHours` and friends, so a fixed *instant* would still encode
 * differently in different timezones. Fixing the wall-clock reading is what
 * makes the bytes match across machines. 1980-01-01 is the earliest a DOS
 * timestamp can represent.
 */
const ARCHIVE_ENTRY_TIME = new Date(1980, 0, 1, 0, 0, 0, 0);

export function zipPublishFileMap(fileContents: ReadonlyMap<string, Buffer>): PublishArchiveResult {
  const archive = new AdmZip();
  for (const [filePath, content] of fileContents) {
    archive.addFile(filePath, content);
  }
  for (const entry of archive.getEntries()) {
    entry.header.time = ARCHIVE_ENTRY_TIME;
  }

  return {
    buffer: archive.toBuffer(),
    fileCount: fileContents.size,
  };
}

/** The archive of a publish. Location metadata is blanked in the buffers given here, which are the caller's own read of
 *  the files: the files on disk keep it. */
export function zipForPublishing(fileContents: ReadonlyMap<string, Buffer>): PublishedArchive {
  const locationUnread = [...fileContents]
    .filter(([, file]) => blankLocation(file))
    .map(([path]) => path);
  return { ...zipPublishFileMap(fileContents), locationUnread };
}

/** `buildPublishFileMap` and `zipForPublishing` in one, without the proxies `publish.ts` bakes in between. */
export function createPublishArchive(
  projectDir: string,
  onLeftOut?: OnLeftOut,
  onOutsideFile?: OnOutsideFile,
): PublishedArchive {
  return zipForPublishing(buildPublishFileMap(projectDir, onLeftOut, onOutsideFile));
}

export function getPublishApiBaseUrl(): string {
  return (
    process.env["HYPERFRAMES_PUBLISHED_PROJECTS_API_URL"] ||
    process.env["HEYGEN_API_URL"] ||
    "https://api2.heygen.com"
  ).replace(/\/$/, "");
}

function archiveArrayBuffer(archive: PublishArchiveResult): ArrayBuffer {
  const arrayBuffer = new ArrayBuffer(archive.buffer.byteLength);
  new Uint8Array(arrayBuffer).set(archive.buffer);
  return arrayBuffer;
}

async function publishProjectArchiveDirect(
  apiBaseUrl: string,
  title: string,
  archive: PublishArchiveResult,
  isPublic: boolean,
  authHeaders: Record<string, string>,
  projectId: string | undefined,
): Promise<PublishedProjectResponse> {
  const body = new FormData();
  body.set("title", title);
  if (isPublic) body.set("is_public", "true");
  if (projectId) body.set("project_id", projectId);
  body.set(
    "file",
    new File([archiveArrayBuffer(archive)], `${title}.zip`, { type: PUBLISH_CONTENT_TYPE }),
  );
  const headers: Record<string, string> = { ...authHeaders };

  const response = await fetchForPublish(
    `${apiBaseUrl}/v1/hyperframes/projects/publish`,
    () => ({
      method: "POST",
      body,
      headers,
      signal: AbortSignal.timeout(uploadTimeoutMs(archive.buffer.byteLength)),
    }),
    "Failed to publish project",
  );

  const payload = await readJson(response);
  const publishedProject = parsePublishedProjectResponse(payload);
  if (!response.ok || !publishedProject) {
    throw await metadataRequestError(response, "Failed to publish project");
  }

  return publishedProject;
}

async function uploadArchiveToPresignedUrl(
  stagedUpload: StagedUploadResponse,
  archive: PublishArchiveResult,
): Promise<void> {
  const presignedUrlTtlMs = stagedUpload.expiresInSeconds * 1000 - PUBLISH_METADATA_TIMEOUT_MS;
  const s3Response = await fetchForPublish(
    stagedUpload.uploadUrl,
    () => ({
      method: "PUT",
      body: new Blob([archiveArrayBuffer(archive)], { type: stagedUpload.contentType }),
      headers: stagedUpload.uploadHeaders,
      signal: AbortSignal.timeout(
        Math.min(uploadTimeoutMs(archive.buffer.byteLength), presignedUrlTtlMs),
      ),
    }),
    "Failed to upload project archive",
    PUBLISH_TRANSPORT_ATTEMPTS,
  );
  if (!s3Response.ok) {
    throw new Error(await readErrorMessage(s3Response, "Failed to upload project archive"));
  }
}

async function publishProjectArchiveStaged(
  apiBaseUrl: string,
  title: string,
  archive: PublishArchiveResult,
  isPublic: boolean,
  authHeaders: Record<string, string>,
  projectId: string | undefined,
): Promise<PublishedProjectResponse | null> {
  const fileName = `${title}.zip`;
  const uploadResponse = await fetchForPublish(
    `${apiBaseUrl}/v1/hyperframes/projects/publish/upload`,
    () => ({
      method: "POST",
      body: JSON.stringify({
        file_name: fileName,
        content_type: PUBLISH_CONTENT_TYPE,
        content_length: archive.buffer.byteLength,
      }),
      headers: {
        ...authHeaders,
        "content-type": "application/json",
      },
      signal: AbortSignal.timeout(PUBLISH_METADATA_TIMEOUT_MS),
    }),
    "Failed to prepare project upload",
    PUBLISH_TRANSPORT_ATTEMPTS,
  );

  if (uploadResponse.status === 404 || uploadResponse.status === 405) {
    return null;
  }

  const uploadPayload = await readJson(uploadResponse);
  const stagedUpload = parseStagedUploadResponse(uploadPayload, archive.buffer.byteLength);
  if (!uploadResponse.ok || !stagedUpload) {
    throw await metadataRequestError(uploadResponse, "Failed to prepare project upload");
  }

  await uploadArchiveToPresignedUrl(stagedUpload, archive);

  const completeResponse = await fetchForPublish(
    `${apiBaseUrl}/v1/hyperframes/projects/publish/complete`,
    () => ({
      method: "POST",
      body: JSON.stringify({
        upload_key: stagedUpload.uploadKey,
        file_name: fileName,
        title,
        ...(isPublic ? { is_public: true } : {}),
        ...(projectId ? { project_id: projectId } : {}),
      }),
      headers: {
        ...authHeaders,
        "content-type": "application/json",
      },
      signal: AbortSignal.timeout(uploadTimeoutMs(archive.buffer.byteLength)),
    }),
    "Failed to finalize project publish",
  );

  const completePayload = await readJson(completeResponse);
  const publishedProject = parsePublishedProjectResponse(completePayload);
  if (!completeResponse.ok || !publishedProject) {
    throw await metadataRequestError(completeResponse, "Failed to publish project");
  }

  return publishedProject;
}

export interface PublishOptions {
  public?: boolean;
  /** Stable project id to update in place. Only sent when authenticated. */
  projectId?: string;
  /** Shared team space id, sent as X-Space-Id so team members converge. Only when authenticated. */
  spaceId?: string;
  /**
   * Pre-built archive to upload instead of building one fresh from
   * `projectDir` via `createPublishArchive`. `publish.ts` passes this so it
   * can bake proxies into the file map between `buildPublishFileMap` and
   * `zipForPublishing` (U6). Without it, the archive built here leaves out
   * every file from outside the project, since no one approved those.
   */
  archive?: PublishArchiveResult;
  /** The credential the caller already checked; `null` publishes anonymously. Resolved here when omitted. */
  credential?: ResolvedCredential | null;
}

export async function publishProjectArchive(
  projectDir: string,
  opts: PublishOptions = {},
): Promise<PublishedProjectResponse> {
  const isPublic = opts.public === true;
  const title = basename(projectDir);
  const archive = opts.archive ?? createPublishArchive(projectDir, undefined, () => false);
  const apiBaseUrl = getPublishApiBaseUrl();
  const credential = await resolvePublishCredential(opts.credential);
  const authHeaders = credential ? buildAuthHeaders(credential) : {};
  // A stable id / team space only mean something to an authenticated owner — the server
  // ignores them otherwise, and anonymous publishes always mint a fresh project.
  const projectId = credential ? opts.projectId : undefined;
  const spaceId = credential ? opts.spaceId : undefined;
  // X-Space-Id rides with the auth headers on the metadata requests only (never the
  // presigned S3 PUT), so the server resolves the shared team space instead of the personal one.
  const metadataHeaders = spaceId ? { ...authHeaders, "x-space-id": spaceId } : authHeaders;
  let result: PublishedProjectResponse;
  try {
    result =
      (await publishProjectArchiveStaged(
        apiBaseUrl,
        title,
        archive,
        isPublic,
        metadataHeaders,
        projectId,
      )) ??
      (await publishProjectArchiveDirect(
        apiBaseUrl,
        title,
        archive,
        isPublic,
        metadataHeaders,
        projectId,
      ));
    // Only a bearer login owns a publish; the server drops one it cannot verify.
    if (credential?.type === "oauth" && !result.claimed) {
      throw new CredentialRejectedError("unclaimed publish");
    }
  } catch (error) {
    if (error instanceof CredentialRejectedError) {
      throw new Error(credential ? rejectedCredentialMessage(credential) : LOGIN_REQUIRED);
    }
    throw error;
  }
  // Remember the server's id + url so the next publish of this directory updates in place.
  if (result.claimed) rememberPublishedLink(projectDir, result, spaceId);
  return result;
}

function rememberPublishedLink(
  projectDir: string,
  result: PublishedProjectResponse,
  spaceId: string | undefined,
): void {
  writeProjectLink(projectDir, {
    projectId: result.projectId,
    url: result.url,
    spaceId: spaceId ?? PERSONAL_SPACE,
  });
}
