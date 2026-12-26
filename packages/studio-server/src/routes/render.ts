import { responseBody } from "@hyperframes/core/failed-response";
import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { createReadStream, existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { lstat, readFile, rm, stat, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import type { StudioApiAdapter, RenderJobState } from "../types.js";
import { VALID_CANVAS_RESOLUTIONS, type CanvasResolution } from "@hyperframes/parsers";
import { formatRenderOutputTimestamp, parseFps, fpsToNumber } from "@hyperframes/core";
import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { RENDER_VARIABLES_FILE } from "@hyperframes/core/project-folders";
import {
  folderGone,
  isLinkFreeWithinProject,
  isPrivateProjectFile,
  mkdirWithinProject,
  resolveWithinProject,
} from "../helpers/safePath.js";
import { projectDirMissing } from "../helpers/projectDirMissing.js";
import { isVariablesPayload, VARIABLES_PAYLOAD_ERROR } from "../helpers/variablesPayload.js";
import { parseEncoderOptions, type EncoderOptionsBody } from "../helpers/encoderOptions.js";
import { parseRenderRange } from "../helpers/renderRange.js";
import { parseSingleByteRange } from "../helpers/mediaRange.js";
import { serveWhileOpen } from "../helpers/servedFiles.js";
import { forgetJobsFinishedLongerThan } from "../helpers/finishedJobs.js";
import { directoryZipResponse } from "../helpers/renderZipStream.js";
import { contentDispositionHeader } from "../helpers/contentDisposition.js";
import { readRenderDirectoryStats } from "../helpers/renderDirectoryStats.js";

const unseenByOtherApps = () => randomBytes(3).toString("hex");

const VALID_RESOLUTIONS = new Set<string>(VALID_CANVAS_RESOLUTIONS);
const RENDER_MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".gif": "image/gif",
  ".png": "image/png",
};
// `.png` serves frames inside a directory render; a loose PNG is never a render artifact.
const RENDER_FILE_EXTENSIONS = [".mp4", ".webm", ".mov", ".gif"] as const;
const RENDER_ARTIFACT_EXTENSIONS = [...RENDER_FILE_EXTENSIONS, ".meta.json"] as const;
const RENDER_FILE_PATTERN = /\.(mp4|webm|mov|gif)$/;

type RenderFormat = "mp4" | "webm" | "mov" | "gif" | "png-sequence";
type RenderArtifactKind = "file" | "directory";

const FORMAT_EXT: Record<RenderFormat, string> = {
  mp4: ".mp4",
  webm: ".webm",
  mov: ".mov",
  gif: ".gif",
  "png-sequence": "",
};

const FORMAT_KIND: Record<RenderFormat, RenderArtifactKind> = {
  mp4: "file",
  webm: "file",
  mov: "file",
  gif: "file",
  "png-sequence": "directory",
};

function isRenderFormat(format: unknown): format is RenderFormat {
  return (
    format === "mp4" ||
    format === "webm" ||
    format === "mov" ||
    format === "gif" ||
    format === "png-sequence"
  );
}

interface RenderArtifact {
  kind: RenderArtifactKind;
  /** Containment-checked, symlinks resolved. */
  path: string;
  /** The literal `renders/<name>` entry, for removals that must not follow a symlink. */
  candidatePath: string;
}

const pathExists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

async function resolveRenderArtifacts(
  directories: readonly string[],
  jobId: string,
  kind: RenderArtifactKind,
): Promise<RenderArtifact[] | null> {
  const artifacts: RenderArtifact[] = [];
  for (const directory of new Set(directories)) {
    if (!(await pathExists(directory))) continue;
    // A job owns only artifacts of its kind: `intro/` beside `intro.mp4` is another render.
    const names: Array<{ kind: RenderArtifactKind; name: string }> =
      kind === "directory"
        ? [
            { kind: "directory", name: jobId },
            { kind: "file", name: `${jobId}.meta.json` },
          ]
        : RENDER_ARTIFACT_EXTENSIONS.map((extension) => ({
            kind: "file" as const,
            name: `${jobId}${extension}`,
          }));
    for (const { kind, name } of names) {
      // A candidate names an entry inside `renders/`, never the folder itself or its parent.
      if (name === "" || name === "." || name === "..") return null;
      const path = resolveWithinProject(directory, name);
      if (!path) return null;
      artifacts.push({ kind, path, candidatePath: join(directory, name) });
    }
  }
  return artifacts;
}

function isRealDirectory(path: string): Promise<boolean> {
  return lstat(path).then(
    (entry) => entry.isDirectory(),
    () => false,
  );
}

function fileWebStream(filePath: string, range?: { start: number; end: number }): ReadableStream {
  return responseBody(serveWhileOpen(filePath, createReadStream(filePath, range)));
}

/**
 * Kind of a job this process has no record of, judged like the listing does. A same-stem
 * file render wins, so a bare name is never removed recursively while a file artifact exists.
 */
async function renderKindOnDisk(
  directories: readonly string[],
  jobId: string,
): Promise<RenderArtifactKind> {
  const candidates = [...new Set(directories)];
  const fileRenders = candidates.flatMap((directory) =>
    RENDER_FILE_EXTENSIONS.map((extension) => join(directory, `${jobId}${extension}`)),
  );
  const hasFileRender = (await Promise.all(fileRenders.map(pathExists))).includes(true);
  if (jobId.startsWith(".") || hasFileRender) return "file";
  for (const directory of candidates) {
    const candidate = join(directory, jobId);
    if (!(await isRealDirectory(candidate))) continue;
    if (await pathExists(join(directory, `${jobId}.meta.json`))) return "directory";
    try {
      if (readRenderDirectoryStats(candidate).frameCount > 0) return "directory";
    } catch {
      continue;
    }
  }
  return "file";
}

async function deleteRenderArtifact(artifact: RenderArtifact): Promise<void> {
  if (artifact.kind === "file") {
    if (await pathExists(artifact.path)) await unlink(artifact.path);
    return;
  }
  // lstat on the literal entry: a symlink is never followed into a recursive removal.
  if (await isRealDirectory(artifact.candidatePath)) {
    await rm(artifact.candidatePath, { recursive: true, force: true });
  }
}

async function directoryDownload(directory: string, jobId: string): Promise<Response | null> {
  if (!(await isRealDirectory(directory))) return null;
  try {
    return directoryZipResponse(directory, jobId);
  } catch {
    return null;
  }
}

interface RenderMeta {
  status?: unknown;
  durationMs?: unknown;
  audioLoweredDb?: unknown;
  frameCount?: unknown;
  size?: unknown;
  audioSidecar?: unknown;
}

async function readRenderMeta(metaPath: string): Promise<RenderMeta | null> {
  try {
    const meta: unknown = JSON.parse(await readFile(metaPath, "utf-8"));
    return meta && typeof meta === "object" ? meta : null;
  } catch {
    return null;
  }
}

type RenderListingRow = {
  id: string;
  filename: string;
  path: string;
  size: number;
  createdAt: number;
  status: "complete" | "failed";
  durationMs?: number;
  audioLoweredDb?: number;
} & ({ kind?: undefined } | { kind: "directory"; frameCount: number; audioSidecar: boolean });

export function registerRenderRoutes(api: Hono, adapter: StudioApiAdapter): void {
  // Scoped job store — not shared across createStudioApi() calls
  const renderJobs = new Map<string, RenderJobState>();
  const CANCEL_SETTLE_MS = 45_000;
  // Outlives the swept job records; a few bytes per render on disk, so never evicted.
  const renderArtifacts = new Map<string, { kind: RenderArtifactKind; outputPath: string }>();

  const nextFreeRenderJobId = (baseId: string, ext: string, rendersDir: string): string => {
    let jobId = baseId;
    for (
      let n = 2;
      renderJobs.has(jobId) ||
      renderArtifacts.has(jobId) ||
      existsSync(join(rendersDir, `${jobId}${ext}`));
      n++
    ) {
      jobId = `${baseId}-${n}`;
    }
    return jobId;
  };

  // A finished job stays readable for 5 minutes after it finishes
  const TTL_MS = 300_000;
  const CLEANUP_INTERVAL_MS = 60_000;
  let cleanupTimer: ReturnType<typeof setInterval> | null = null;

  const cleanupEnabled = () =>
    typeof process !== "undefined" &&
    process.env.NODE_ENV !== "production" &&
    !process.argv.includes("build");

  const cleanupFinishedJobs = () => {
    forgetJobsFinishedLongerThan(TTL_MS, renderJobs, (job) => job.status !== "rendering");
    if (renderJobs.size === 0 && cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }
  };

  const ensureCleanupTimer = () => {
    if (cleanupTimer || !cleanupEnabled()) return;
    cleanupTimer = setInterval(cleanupFinishedJobs, CLEANUP_INTERVAL_MS);
    if (typeof cleanupTimer === "object" && "unref" in cleanupTimer) {
      cleanupTimer.unref();
    }
  };

  ensureCleanupTimer();

  // Start a render
  api.post("/projects/:id/render", async (c) => {
    const project = await adapter.resolveProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);

    const body = (await c.req.json().catch(() => ({}))) as EncoderOptionsBody & {
      // Polymorphic per design note in core.types.Fps:
      //   number → integer fps (e.g. 30)
      //   string → rational fps (e.g. "30000/1001" for NTSC 29.97)
      // Decimals are rejected on purpose so the exact denominator stays
      // unambiguous (29.97 ≠ 30000/1001 when ffmpeg consumes them).
      fps?: number | string;
      quality?: string;
      format?: string;
      resolution?: string;
      composition?: string;
      // Browser telemetry id, so the server-emitted render outcome is
      // attributed to the user who triggered the render (joinable funnel).
      telemetryDistinctId?: string;
      // Explicit "this browser profile opted out" flag. Distinct from simply
      // omitting the id: an OLD client omits it too, and that case falls back
      // to the install anonymousId. Only an explicit `true` suppresses.
      telemetryOptOut?: boolean;
      // Composition-variable overrides ({variableId: value}), injected as
      // window.__hfVariables — same channel as `hyperframes render --variables`.
      variables?: Record<string, unknown>;
      gpu?: boolean;
      previewMotionBlur?: boolean;
      pageMotionBlur?: unknown;
      start?: unknown;
      end?: unknown;
    };
    const format: RenderFormat = isRenderFormat(body.format) ? body.format : "mp4";
    const kind = FORMAT_KIND[format];

    // Default to 30 fps when unset or unparseable. The route stays lenient on
    // invalid fps values (matching the lenient handling of `resolution` and
    // `quality` already in this file) — the producer surfaces a clearer error
    // message if the caller really did mean to fail loudly.
    const fpsParse = body.fps === undefined ? null : parseFps(body.fps);
    const requestedFps = fpsParse && fpsParse.ok ? fpsParse.value : { num: 30, den: 1 };
    const fps =
      format === "gif" && fpsToNumber(requestedFps) > 30 ? { num: 30, den: 1 } : requestedFps;
    const quality = ["draft", "standard", "high"].includes(body.quality ?? "")
      ? (body.quality as string)
      : "standard";
    const outputResolution = VALID_RESOLUTIONS.has(body.resolution ?? "")
      ? (body.resolution as CanvasResolution)
      : undefined;
    let composition: string | undefined;
    if (typeof body.composition === "string" && body.composition.length > 0) {
      // `body.composition` is attacker-controlled (from c.req.json()).
      // resolveWithinProject dereferences symlinks, so an in-project symlink
      // pointing outside the root can't smuggle the render target out.
      if (!resolveWithinProject(project.dir, body.composition)) {
        if (folderGone(project.dir)) return projectDirMissing(c);
        return c.json({ error: "composition path must be within the project directory" }, 400);
      }
      composition = body.composition;
    }

    // Unlike fps/quality (lenient with safe fallbacks), a malformed variables
    // payload means the user's values would be silently dropped — fail loudly.
    let variables: Record<string, unknown> | undefined;
    if (body.variables !== undefined) {
      if (!isVariablesPayload(body.variables)) {
        return c.json({ error: VARIABLES_PAYLOAD_ERROR }, 400);
      }
      variables = body.variables;
    }

    const encoder = parseEncoderOptions(body, format);
    if (!encoder.ok) return c.json({ error: encoder.error }, 400);
    const range = parseRenderRange(body);
    if (!range.ok) return c.json({ error: range.error }, 400);

    const requestedPageMotionBlur = body.pageMotionBlur;
    if (requestedPageMotionBlur !== undefined && requestedPageMotionBlur !== "off") {
      return c.json({ error: "pageMotionBlur must be off when supplied" }, 400);
    }
    const pageMotionBlur =
      requestedPageMotionBlur === undefined && body.previewMotionBlur === false
        ? "off"
        : requestedPageMotionBlur;

    const rendersDir = adapter.rendersDir(project);
    mkdirWithinProject(project.dir, rendersDir);
    const ext = FORMAT_EXT[format];
    const jobId = nextFreeRenderJobId(
      `${project.id}_${formatRenderOutputTimestamp(new Date())}-${unseenByOtherApps()}`,
      ext,
      rendersDir,
    );
    const outputName = `${jobId}${ext}`;
    const outputPath = join(rendersDir, outputName);
    // A directory output is later removed recursively, so it must resolve inside renders/.
    const checkedOutput = resolveWithinProject(rendersDir, outputName);
    if (!checkedOutput || isPrivateProjectFile(project.dir, checkedOutput)) {
      return c.json({ error: "forbidden" }, 403);
    }

    const jobState = adapter.startRender({
      project,
      outputPath,
      format,
      fps,
      quality,
      jobId,
      outputResolution,
      composition,
      variables,
      ...encoder.options,
      useGpu: body.gpu === true && format === "mp4",
      distinctId:
        typeof body.telemetryDistinctId === "string" ? body.telemetryDistinctId : undefined,
      telemetryOptOut: body.telemetryOptOut === true,
      ...(pageMotionBlur === undefined ? {} : { pageMotionBlur }),
      ...(range.range ? { range: range.range } : {}),
    });
    jobState.kind ??= kind;
    renderJobs.set(jobId, jobState);
    renderArtifacts.set(jobId, { kind, outputPath });

    ensureCleanupTimer();

    return c.json({ jobId, status: "rendering" });
  });

  api.put("/projects/:id/render-variables", async (c) => {
    const project = await adapter.resolveProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    const values: unknown = await c.req.json().catch(() => undefined);
    if (!isVariablesPayload(values)) return c.json({ error: VARIABLES_PAYLOAD_ERROR }, 400);
    if (folderGone(project.dir)) return projectDirMissing(c);
    // The variable ids are the composition's, so a write through a link could put chosen JSON in package.json. A link
    // on the way is refused; a link in the file's place is replaced by the rename, not written through.
    const path = join(project.dir, RENDER_VARIABLES_FILE);
    if (!isLinkFreeWithinProject(project.dir, dirname(path))) {
      return c.json({ error: "forbidden", why: "link" }, 403);
    }
    mkdirWithinProject(project.dir, dirname(path));
    replaceFileAtomically(path, JSON.stringify(values, null, 2) + "\n", 0o644);
    return c.json({ path: RENDER_VARIABLES_FILE });
  });

  // SSE progress stream
  api.get("/render/:jobId/progress", (c) => {
    const { jobId } = c.req.param();
    const job = renderJobs.get(jobId);
    if (!job) return c.json({ error: "not found" }, 404);

    return streamSSE(c, async (stream) => {
      while (true) {
        const current = renderJobs.get(jobId);
        if (!current) break;
        await stream.writeSSE({
          event: "progress",
          data: JSON.stringify({
            progress: current.progress,
            status: current.status,
            stage: current.stage,
            error: current.error,
            ...(current.status === "complete" && current.audioLoweredDb !== undefined
              ? { audioLoweredDb: current.audioLoweredDb }
              : {}),
          }),
        });
        if (current.status !== "rendering") break;
        await stream.sleep(500);
      }
    });
  });

  // Cancel an in-flight render. Marks the job cancelled immediately (so the
  // SSE stream terminates) and invokes the adapter's abort hook when present.
  api.post("/render/:jobId/cancel", async (c) => {
    const { jobId } = c.req.param();
    const job = renderJobs.get(jobId);
    if (!job) return c.json({ error: "not found" }, 404);
    if (job.status === "rendering") {
      job.status = "cancelled";
      let giveUp: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise((done) => (giveUp = setTimeout(done, CANCEL_SETTLE_MS)));
      try {
        await Promise.race([job.cancel?.(), late]);
      } finally {
        clearTimeout(giveUp);
      }
    }
    return c.json({ status: job.status });
  });

  const isPlainFile = (path: string): boolean => {
    try {
      return lstatSync(path).isFile();
    } catch {
      return false;
    }
  };

  function renderContentType(filePath: string): string {
    const ext = Object.keys(RENDER_MIME).find((e) => filePath.endsWith(e));
    return (ext && RENDER_MIME[ext]) ?? "video/mp4";
  }

  function renderFileResponse(
    filePath: string,
    disposition: "inline" | "attachment",
    filename: string,
    method: string,
    range?: { header?: string; ifRange?: string },
  ): Response {
    const contentType = renderContentType(filePath);
    const totalSize = statSync(filePath).size;
    const baseHeaders = {
      "Content-Type": contentType,
      "Content-Disposition": contentDispositionHeader(disposition, filename),
      ...(disposition === "inline" ? { "Accept-Ranges": "bytes" } : {}),
    };
    const parsedRange =
      disposition === "inline" && method === "GET" && range?.ifRange === undefined
        ? parseSingleByteRange(range?.header, totalSize)
        : null;
    if (parsedRange) {
      if ("unsatisfiable" in parsedRange) {
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${totalSize}` },
        });
      }
      const { start, end } = parsedRange;
      return new Response(fileWebStream(filePath, { start, end }), {
        status: 206,
        headers: {
          ...baseHeaders,
          "Content-Range": `bytes ${start}-${end}/${totalSize}`,
          "Content-Length": String(end - start + 1),
        },
      });
    }
    const headers = { ...baseHeaders, "Content-Length": String(totalSize) };
    if (method === "HEAD" || totalSize === 0) return new Response(null, { headers });
    return new Response(fileWebStream(filePath), { headers });
  }

  const serveJobOutput = (
    jobId: string,
    disposition: "inline" | "attachment",
    method: string,
    range?: { header?: string; ifRange?: string },
  ): Response | null => {
    const job = renderJobs.get(jobId);
    if (!job?.outputPath || job.kind === "directory" || !isPlainFile(job.outputPath)) return null;
    return renderFileResponse(job.outputPath, disposition, basename(job.outputPath), method, range);
  };

  api.get("/render/:jobId/view", (c) => {
    return (
      serveJobOutput(c.req.param("jobId"), "inline", c.req.method, {
        header: c.req.header("Range"),
        ifRange: c.req.header("If-Range"),
      }) ?? c.json({ error: "not found" }, 404)
    );
  });

  api.get("/render/:jobId/download", async (c) => {
    const { jobId } = c.req.param();
    const job = renderJobs.get(jobId);
    if (job?.kind === "directory") {
      const archive =
        job.status === "rendering" ? null : await directoryDownload(job.outputPath, jobId);
      return archive ?? c.json({ error: "not found" }, 404);
    }
    return serveJobOutput(jobId, "attachment", c.req.method) ?? c.json({ error: "not found" }, 404);
  });

  async function renderDirectories(jobId: string): Promise<string[]> {
    const outputPath = renderArtifacts.get(jobId)?.outputPath;
    if (outputPath) return [dirname(outputPath)];

    const projects = await adapter.listProjects();
    return projects.map((project) => adapter.rendersDir(project));
  }

  // Delete render
  api.delete("/render/:jobId", async (c) => {
    const { jobId } = c.req.param();
    // `.` and `..` would name the renders folder itself; the router's normalizing is not trusted.
    if (
      jobId === "" ||
      jobId === "." ||
      jobId === ".." ||
      jobId.includes("/") ||
      jobId.includes("\\") ||
      jobId.includes("\0")
    ) {
      return c.json({ error: "forbidden" }, 403);
    }
    // The producer publishes from a hidden staging sibling at the end; a delete now removes nothing.
    if (renderJobs.get(jobId)?.status === "rendering") {
      return c.json({ error: "render in progress; cancel it first" }, 409);
    }
    const directories = await renderDirectories(jobId);
    const kind: RenderArtifactKind =
      renderArtifacts.get(jobId)?.kind ?? (await renderKindOnDisk(directories, jobId));
    const artifacts = await resolveRenderArtifacts(directories, jobId, kind);
    if (!artifacts) return c.json({ error: "forbidden" }, 403);

    for (const artifact of artifacts) await deleteRenderArtifact(artifact);
    renderJobs.delete(jobId);
    renderArtifacts.delete(jobId);
    return c.json({ deleted: true });
  });

  // Serve render file directly from disk (no in-memory map dependency)
  api.get("/projects/:id/renders/file/*", async (c) => {
    const project = await adapter.resolveProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    const filename = c.req.path.split("/renders/file/")[1];
    if (!filename) return c.json({ error: "missing filename" }, 400);
    const rendersDir = adapter.rendersDir(project);
    // Containment guard: the filename is attacker-controlled wildcard input, so
    // route it through the same chokepoint every other project-scoped path uses.
    // Literal `..` is collapsed upstream by the URL parser, but a bare join() +
    // readFileSync still followed an in-rendersDir symlink pointing outside the
    // dir; resolveWithinProject canonicalizes with realpath before serving.
    const fp = resolveWithinProject(rendersDir, filename);
    if (!fp || isPrivateProjectFile(project.dir, fp)) return c.json({ error: "forbidden" }, 403);
    if (!existsSync(fp) || !statSync(fp).isFile()) return c.json({ error: "not found" }, 404);
    return renderFileResponse(fp, "inline", basename(filename), c.req.method, {
      header: c.req.header("Range"),
      ifRange: c.req.header("If-Range"),
    });
  });

  // List renders
  api.get("/projects/:id/renders", async (c) => {
    const project = await adapter.resolveProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    const rendersDir = adapter.rendersDir(project);
    if (!existsSync(rendersDir)) return c.json({ renders: [] });
    const rows: RenderListingRow[] = [];
    for (const entry of readdirSync(rendersDir, { withFileTypes: true })) {
      // Dot-prefixed entries include the producer's staging dirs; Dirent never follows symlinks.
      if (entry.name.startsWith(".")) continue;
      const isDirectory = entry.isDirectory();
      if (!isDirectory && !RENDER_FILE_PATTERN.test(entry.name)) continue;
      const fp = resolveWithinProject(rendersDir, entry.name);
      if (!fp || isPrivateProjectFile(project.dir, fp)) continue;

      const rid = isDirectory ? entry.name : entry.name.replace(RENDER_FILE_PATTERN, "");
      const meta = await readRenderMeta(join(rendersDir, `${rid}.meta.json`));
      let stat;
      try {
        stat = statSync(fp);
      } catch {
        continue;
      }
      // A stale failed sidecar can remain after a retry succeeds. An existing
      // output artifact is authoritative for the list view; don't present a
      // downloadable render as failed solely because an earlier attempt left
      // behind failed metadata.
      const status: "complete" | "failed" =
        meta?.status === "failed" && !existsSync(fp) ? "failed" : "complete";
      const durationMs =
        typeof meta?.durationMs === "number" && meta.durationMs ? meta.durationMs : undefined;
      const audioLoweredDb =
        typeof meta?.audioLoweredDb === "number" ? meta.audioLoweredDb : undefined;
      const base = {
        id: rid,
        filename: entry.name,
        path: fp,
        createdAt: stat.mtimeMs,
        status,
        durationMs,
        ...(audioLoweredDb !== undefined ? { audioLoweredDb } : {}),
      };

      if (!isDirectory) {
        rows.push({ ...base, size: stat.size });
        continue;
      }

      let frameCount: number;
      let size: number;
      let audioSidecar: boolean;
      if (typeof meta?.frameCount === "number" && typeof meta.size === "number") {
        frameCount = meta.frameCount;
        size = meta.size;
        audioSidecar = meta.audioSidecar === true;
      } else {
        try {
          ({ frameCount, size, audioSidecar } = readRenderDirectoryStats(fp));
        } catch {
          continue;
        }
        if (frameCount === 0 && !meta) continue;
      }
      rows.push({ ...base, kind: "directory", size, frameCount, audioSidecar });
    }
    rows.sort((a, b) => b.createdAt - a.createdAt);

    // Register on-disk renders that aren't in the current session's job map
    // so they remain downloadable after a server restart.
    for (const row of rows) {
      if (!renderJobs.has(row.id)) {
        const kind = row.kind === "directory" ? "directory" : "file";
        renderJobs.set(row.id, {
          id: row.id,
          status: row.status,
          progress: 100,
          outputPath: row.path,
          kind,
        });
        renderArtifacts.set(row.id, { kind, outputPath: row.path });
      }
    }
    return c.json({ renders: rows.map(({ path: _path, ...render }) => render) });
  });
}
