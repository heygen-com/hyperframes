import { failCommand } from "./commandResult.js";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { readProjectFile } from "@hyperframes/parsers/asset-resolution";
import { errorBox } from "../ui/format.js";
import { trackCommandFailure } from "../telemetry/events.js";
import { pathArg } from "./shellArg.js";

export interface ProjectDir {
  dir: string;
  name: string;
  indexPath: string;
}

/** The bundler takes a project-relative path. Omit the default to retain project-wide checks. */
export function alternateEntry(project: ProjectDir): string | undefined {
  const entry = relative(project.dir, project.indexPath).split(sep).join("/");
  return entry === "index.html" ? undefined : entry;
}

export interface ResolveProjectOptions {
  requireIndex?: boolean;
  allowEmptyIndex?: boolean;
  entry?: string;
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
  const readsIndex =
    options.entry === undefined
      ? options.requireIndex !== false
      : resolve(dir, options.entry) === indexPath;
  if (readsIndex && !options.allowEmptyIndex && isEmptyFile(indexPath)) {
    throw new InvalidProjectError(
      "index.html is empty: " + indexPath,
      "There is no composition in it to read.",
      emptyIndexHint(dir),
    );
  }

  return { dir, name, indexPath };
}

function emptyIndexHint(dir: string): string {
  const shown = pathArg(dir);
  const at = dir === process.cwd() || shown === null ? "" : ` --dir ${shown}`;
  const from = shown === null ? "from the project folder, " : "";
  return (
    "Write the composition into it. If this project has a recorded history, " +
    `${from}npx hyperframes history${at} lists the change that emptied it, and ` +
    `npx hyperframes history undo <its id>${at} takes it back.`
  );
}

function isEmptyFile(path: string): boolean {
  const read = readProjectFile(path);
  return read.kind === "file" && read.text.trim() === "";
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
  const project = resolveProject(dir, { requireIndex: file === join(dir, "index.html") });
  return file === project.indexPath ? { project } : { project, entryFile: file };
}

export function isUnderCompositions(projectDir: string, file: string): boolean {
  return relative(projectDir, file).split(sep)[0] === "compositions";
}
