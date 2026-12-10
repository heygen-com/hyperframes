import { existsSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { CliUsageError } from "../utils/commandResult.js";
import { resolveProject, type ProjectDir } from "../utils/project.js";

export interface SnapshotTarget {
  project: ProjectDir;
  /** Absolute path of the page to capture when it is not the project's index.html. */
  entryFile?: string;
}

/** The nearest folder above file holding index.html or hyperframes.json, never past a .git; else file's own folder. */
export function snapshotProjectRoot(file: string): string {
  const own = dirname(file);
  for (let dir = own; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "index.html")) || existsSync(join(dir, "hyperframes.json"))) {
      return dir;
    }
    if (existsSync(join(dir, ".git")) || dirname(dir) === dir) return own;
  }
}

export function resolveSnapshotTarget(arg: string | undefined): SnapshotTarget {
  const file = arg === undefined ? undefined : resolve(arg);
  if (file === undefined || !statSync(file, { throwIfNoEntry: false })?.isFile()) {
    return { project: resolveProject(arg) };
  }
  if (!/\.html?$/i.test(file)) {
    throw new CliUsageError(
      `${basename(file)} is not an HTML file; pass a project folder or an .html file`,
    );
  }
  const project = resolveProject(snapshotProjectRoot(file), { requireIndex: false });
  return file === project.indexPath ? { project } : { project, entryFile: file };
}

/** The entry as a project-relative POSIX path, the form the bundler takes. */
export function entryPath(projectDir: string, entryFile: string): string {
  return relative(projectDir, entryFile).split(sep).join("/");
}

/** A static page (no data-composition-id root) is captured once at 0 s unless the run asked for timed frames. */
export function durationlessTimes(
  duration: number,
  staticPage: boolean,
  opts: { at?: number[]; range?: unknown; composition?: string; review?: boolean },
): number[] | undefined {
  const timed = opts.at?.length || opts.range || opts.composition || opts.review;
  return staticPage && duration <= 0 && !timed ? [0] : undefined;
}
