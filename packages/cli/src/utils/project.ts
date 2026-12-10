import { failCommand } from "./commandResult.js";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { errorBox } from "../ui/format.js";
import { trackCommandFailure } from "../telemetry/events.js";

export interface ProjectDir {
  dir: string;
  name: string;
  indexPath: string;
}

export interface ResolveProjectOptions {
  requireIndex?: boolean;
  searchParents?: boolean;
}

export class InvalidProjectError extends Error {
  readonly title: string;
  readonly hint?: string;
  readonly suggestion?: string;

  constructor(title: string, hint?: string, suggestion?: string) {
    super(title);
    this.name = "InvalidProjectError";
    this.title = title;
    this.hint = hint;
    this.suggestion = suggestion;
  }
}

export function resolveProjectOrThrow(
  dirArg: string | undefined,
  options: ResolveProjectOptions = {},
): ProjectDir {
  const trimmed = dirArg?.trim();
  if (trimmed === "#") {
    throw new InvalidProjectError(
      "Invalid project directory: #",
      "# is a URL fragment, not a project path.",
      "Run hyperframes preview . from your project directory.",
    );
  }

  const start = resolve(dirArg ?? ".");
  const dir =
    options.searchParents && dirArg === undefined
      ? projectHolding(join(start, "index.html"))
      : start;
  const name = basename(dir);
  const indexPath = resolve(dir, "index.html");

  if (existsSync(dir) && !statSync(dir).isDirectory()) {
    throw new InvalidProjectError(
      "Not a directory: " + dir,
      basename(dir) + " is a file; this command takes the project folder.",
      "Pass the folder that holds index.html: " + projectHolding(dir),
    );
  }
  if (!existsSync(dir)) {
    throw new InvalidProjectError("Not a directory: " + dir);
  }
  if (options.requireIndex !== false && !existsSync(indexPath)) {
    throw new InvalidProjectError(
      "No composition found in " + dir,
      "No index.html file found.",
      "Run npx hyperframes init to create a new composition.",
    );
  }

  return { dir, name, indexPath };
}

export function resolveProject(
  dirArg: string | undefined,
  options: ResolveProjectOptions = {},
): ProjectDir {
  try {
    return resolveProjectOrThrow(dirArg, options);
  } catch (err) {
    if (err instanceof InvalidProjectError) {
      // Reported here: several commands catch this failure and never reach the executable boundary.
      trackCommandFailure(process.argv[2] ?? "unknown", err);
      errorBox(err.title, err.hint, err.suggestion);
      failCommand(1, err);
    }
    throw err;
  }
}

export interface LintTarget {
  project: ProjectDir;
  entryFile?: string;
}

function projectHolding(file: string): string {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "index.html"))) return dir;
    if (dirname(dir) === dir) return dirname(file);
  }
}

/** The nearest folder from file's own up holding index.html or hyperframes.json; the walk ends after a folder with .git, before home unless home is file's own folder, and at the filesystem root, giving file's own folder. */
export function projectRootForFile(file: string, home: string = homedir()): string {
  const own = dirname(file);
  for (let dir = own; dir !== home || dir === own; dir = dirname(dir)) {
    if (existsSync(join(dir, "index.html")) || existsSync(join(dir, "hyperframes.json"))) {
      return dir;
    }
    if (dir === home || existsSync(join(dir, ".git")) || dirname(dir) === dir) break;
  }
  return own;
}

export function resolveLintTarget(arg: string | undefined): LintTarget {
  const file = arg === undefined ? undefined : resolve(arg);
  if (file === undefined || !statSync(file, { throwIfNoEntry: false })?.isFile()) {
    return { project: resolveProject(arg) };
  }
  const dir = projectRootForFile(file);
  const project = resolveProject(dir, { requireIndex: false });
  return file === project.indexPath ? { project } : { project, entryFile: file };
}

export function isUnderCompositions(projectDir: string, file: string): boolean {
  return relative(projectDir, file).split(sep)[0] === "compositions";
}
