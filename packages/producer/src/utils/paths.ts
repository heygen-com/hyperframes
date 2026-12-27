/**
 * Path resolution utilities for the render pipeline.
 */

import {
  basename,
  join,
  sep,
  resolve as nodeResolve,
  relative as nodeRelative,
  isAbsolute as nodeIsAbsolute,
} from "node:path";
import { fileURLToPath } from "node:url";
import { shownFile, withOwnerPaths } from "@hyperframes/engine";
import { isPrivateFileUnder, isSafePath, isStudioPrivatePath } from "@hyperframes/core/safe-path";
import {
  type LeftOutReason,
  leftOutWarning,
  linksOutside,
  type OutsideFilePolicy,
  outsideLinkRefusal,
} from "@hyperframes/studio-server/outside-file";

export type { OutsideFilePolicy };
import { realFilePath } from "@hyperframes/studio-server/safe-path";

export interface RenderPaths {
  absoluteProjectDir: string;
  absoluteOutputPath: string;
}

const DEFAULT_RENDERS_DIR =
  process.env.PRODUCER_RENDERS_DIR ??
  // fileURLToPath (not URL.pathname): on Windows .pathname is "/D:/..." which
  // resolves to a bogus renders dir.
  nodeResolve(fileURLToPath(import.meta.url), "../../..", "renders");

type PathModuleLike = {
  resolve: (...segments: string[]) => string;
  relative: (from: string, to: string) => string;
  isAbsolute: (path: string) => boolean;
};

const LEADING_PARENT_SEGMENT_RE = /^\.\.(?:[\\/]|$)/;

type IsPathInsideOptions = {
  pathModule?: PathModuleLike;
};

/**
 * Cross-platform containment check.
 *
 * `child.startsWith(parent + "/")` breaks on Windows because the path
 * separator is `\`, not `/`. This helper uses `path.relative()` which
 * normalises separators per-platform and returns `..`-prefixed output
 * for out-of-tree paths — the canonical way to ask "is `child` inside
 * `parent`?" on every supported OS.
 *
 * Both inputs are normalised via `resolve()` so callers don't need to.
 * Equality counts as "inside" (a directory contains itself).
 */
export function isPathInside(
  childPath: string,
  parentPath: string,
  options: IsPathInsideOptions = {},
): boolean {
  const resolvePath = options.pathModule?.resolve ?? nodeResolve;
  const relativePath = options.pathModule?.relative ?? nodeRelative;
  const isPathAbsolute = options.pathModule?.isAbsolute ?? nodeIsAbsolute;
  const absChild = resolvePath(childPath);
  const absParent = resolvePath(parentPath);
  if (absChild === absParent) return true;
  const rel = relativePath(absParent, absChild);
  // `relative()` returns "" when paths are equal, ".." or "..\\foo" when child
  // is above the parent, and an absolute path when they live on different
  // drives/volumes (Windows) — none of which count as "inside".
  return rel !== "" && !LEADING_PARENT_SEGMENT_RE.test(rel) && !isPathAbsolute(rel);
}

/** `error` with `paths` as the owner's files, those of them that are files of the project. */
export function withProjectFile<E extends Error>(
  error: E,
  projectDir: string,
  ...paths: string[]
): E {
  const inside = paths.filter((path) => isPathInside(path, projectDir));
  const files = inside.map((path) => nodeRelative(projectDir, path).split(sep).join("/"));
  return withOwnerPaths(error, files.filter(Boolean));
}

/** True when `assetRoot` is set and `path`, symlinks resolved, leaves it. */
export function escapesAssetRoot(path: string, assetRoot: string | undefined): boolean {
  return assetRoot !== undefined && !isSafePath(assetRoot, path);
}

/** Why a trusted local render leaves out `path`, which leads outside `projectDir`, as publish does; null to bring it in. */
export function outsideAssetRefusal(
  projectDir: string,
  path: string,
  policy: OutsideFilePolicy = {},
): LeftOutReason | null {
  if (linksOutside(projectDir, path)) return outsideLinkRefusal(projectDir, path, policy);
  const privateByAnotherSpelling =
    !isPathInside(path, projectDir) && isPrivateFileUnder(projectDir, path, isStudioPrivatePath);
  return privateByAnotherSpelling ? "blocklisted" : null;
}

export const leftOutOfRender = (file: string, reference: string, reason: LeftOutReason): string =>
  leftOutWarning(file, shownFile(reference), reason, "render");

/** True, after a warning, when a trusted local render must not serve or copy `path`, a project file that leads outside. */
export function refusesOutsideLink(
  projectDir: string,
  path: string,
  warn: (line: string) => void,
  policy: OutsideFilePolicy = {},
) {
  const refusal = outsideAssetRefusal(projectDir, path, policy);
  if (!refusal) return false;
  const file = nodeRelative(projectDir, path).split(sep).join("/");
  warn(leftOutOfRender(shownFile(file), realFilePath(path), refusal));
  return true;
}

/**
 * Build a safe, cross-platform relative key for an absolute asset path
 * that lives outside the project directory.
 *
 * Windows absolute paths (`D:\coder\assets\segment.wav`) break two
 * downstream assumptions when passed as-is to `path.join(compileDir, key)`:
 *   1. The drive letter makes the path absolute, so `join()` silently
 *      discards `compileDir`.
 *   2. The backslashes and colon are invalid inside some OS sandboxes
 *      and HTTP URL encodings.
 *
 * We sanitise into `hf-ext/...` form using forward slashes, stripping
 * the colon after drive letters, the Windows extended-length prefix
 * (`\\?\`), and the UNC prefix (`\\server\share\`). The result is a
 * pure relative path that joins cleanly on every platform.
 *
 * Caller contract: `absPath` is expected to be canonical — typically
 * produced by `path.resolve()` upstream. This helper does NOT strip
 * `..` components on its own. `isPathInside` at copy time is the
 * defensive backstop.
 */
export function toExternalAssetKey(absPath: string): string {
  // Short-circuit if already a sanitised key — prevents double-wrap
  // producing `hf-ext/hf-ext/...`.
  if (absPath.startsWith("hf-ext/")) return absPath;

  // Normalise to forward slashes first so every subsequent pattern is
  // separator-agnostic.
  let normalised = absPath.replace(/\\/g, "/");

  // Windows extended-length prefix: `//?/` (was `\\?\`). Strip entirely —
  // the actual path follows. `//?/UNC/server/share/...` is the UNC
  // extended-length form; normalise to match the UNC branch below.
  normalised = normalised.replace(/^\/\/\?\/UNC\//i, "//");
  normalised = normalised.replace(/^\/\/\?\//, "");

  // UNC paths (`\\server\share\file`). Collapse to
  // `unc/server/share/file` so two different servers can't collide
  // under the same relative key.
  normalised = normalised.replace(/^\/\/([^/]+)\//, "unc/$1/");

  // Strip remaining leading forward slashes (Unix absolute).
  normalised = normalised.replace(/^\/+/, "");

  // Strip a leading drive-letter colon (Windows: "D:/coder" → "D/coder").
  normalised = normalised.replace(/^([A-Za-z]):\/?/, "$1/");

  return "hf-ext/" + normalised;
}

export function formatCaptureFrameName(index: number, ext: string): string {
  return `frame_${String(index).padStart(6, "0")}.${ext}`;
}

export function formatExportFrameName(index: number, ext: string): string {
  return `frame_${String(index + 1).padStart(6, "0")}.${ext}`;
}

export function resolveRenderPaths(
  projectDir: string,
  outputPath: string | null | undefined,
  rendersDir: string = DEFAULT_RENDERS_DIR,
): RenderPaths {
  const absoluteProjectDir = nodeResolve(projectDir);
  const projectName = basename(absoluteProjectDir);
  const resolvedOutputPath = outputPath ?? join(rendersDir, `${projectName}.mp4`);
  const absoluteOutputPath = nodeResolve(resolvedOutputPath);

  return { absoluteProjectDir, absoluteOutputPath };
}
