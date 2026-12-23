import { compareFiles } from "@hyperframes/core/file-id";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import {
  lstatIfAny,
  plainTailSync,
  runSteps,
  step,
  type PlainTail,
  type Steps,
} from "./fsSteps.js";

// The records the CLI and the desktop app keep in a project's .hyperframes/. A project can be a clone of someone
// else's repo, so a link in place of the folder or of a record is never followed, on reading or on writing.
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const NON_BLOCK = constants.O_NONBLOCK ?? 0;

/** A record's folder, each level made if asked; null when anything but a real folder holds a level's name. */
function* recordsDirSteps(projectDir: string, name: string): Steps<string | null> {
  let dir = projectDir;
  for (const part of [".hyperframes", ...name.split("/").slice(0, -1)]) {
    dir = join(dir, part);
    try {
      if (!(yield* step("lstat", dir)).isDirectory()) return null;
    } catch {
      return null;
    }
  }
  return dir;
}

function madeRecordsDir(projectDir: string, name: string): { dir: string } | { refused: string } {
  let dir = projectDir;
  for (const part of [".hyperframes", ...name.split("/").slice(0, -1)]) {
    dir = join(dir, part);
    try {
      if (!lstatSync(dir).isDirectory())
        return { refused: `a link or anything but a folder holds ${relative(projectDir, dir)}` };
    } catch {
      try {
        mkdirSync(dir);
      } catch (err) {
        return { refused: `${relative(projectDir, dir)} could not be made (${codeOf(err)})` };
      }
    }
  }
  return { dir };
}

function recordsDir(projectDir: string, name: string, create = false): string | null {
  if (!create) return runSteps(recordsDirSteps(projectDir, name));
  const made = madeRecordsDir(projectDir, name);
  return "dir" in made ? made.dir : null;
}

const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code ?? String(err);

const recordFile = (name: string) => name.split("/").at(-1) ?? name;

function plainFileAt(fd: number, path: string) {
  const stats = fstatSync(fd, { bigint: true });
  const named = lstatSync(path, { bigint: true });
  return stats.isFile() && named.isFile() && compareFiles(named, stats) !== "different"
    ? stats
    : null;
}

const readPlainTail = plainTailSync;

export function readPlainFile(path: string, maxBytes: number): string {
  return readPlainTail(path, maxBytes)?.text ?? "";
}

export function* readRecordTailSteps(
  projectDir: string,
  name: string,
  maxBytes: number,
): Steps<PlainTail | null> {
  const dir = yield* recordsDirSteps(projectDir, name);
  return dir ? yield* step("plainTail", join(dir, recordFile(name)), maxBytes) : null;
}

export const readRecordTail = (projectDir: string, name: string, maxBytes: number) =>
  runSteps(readRecordTailSteps(projectDir, name, maxBytes));

export function readRecord(projectDir: string, name: string, maxBytes: number): string {
  return readRecordTail(projectDir, name, maxBytes)?.text ?? "";
}

/** When a record last changed; 0 when it is missing or not a plain file. */
export function recordChangedAt(projectDir: string, name: string): number {
  const dir = recordsDir(projectDir, name);
  try {
    const stats = dir ? lstatSync(join(dir, recordFile(name))) : null;
    return stats?.isFile() ? stats.mtimeMs : 0;
  } catch {
    return 0;
  }
}

/** A file written whole through a temp file renamed over it, so a link in its place is replaced, never written
 * through, and a crash mid-write leaves the old file. False when it could not be written. */
export function replaceFile(path: string, data: string, mode: number): boolean {
  try {
    replaceFileAtomically(path, data, mode);
    return true;
  } catch {
    return false;
  }
}

/** A record written whole and owner-only, in real folders all the way from .hyperframes. */
export function writeRecord(projectDir: string, name: string, data: string): boolean {
  const dir = recordsDir(projectDir, name, true);
  return dir !== null && replaceFile(join(dir, recordFile(name)), data, 0o600);
}

export function appendRecord(projectDir: string, name: string, data: string): string | undefined {
  const made = madeRecordsDir(projectDir, name);
  if ("refused" in made) return made.refused;
  const path = join(made.dir, recordFile(name));
  if (recordKind(projectDir, name) === "other")
    return "a link or anything but a plain file holds its name";
  let fd: number;
  try {
    const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT;
    fd = openSync(path, flags | NO_FOLLOW | NON_BLOCK, 0o600);
  } catch (err) {
    return `it could not be opened (${codeOf(err)})`;
  }
  try {
    const nlink = plainFileAt(fd, path)?.nlink;
    if (nlink === undefined) return "another file took its name while it was opened";
    if (nlink > 1n) return "it is a hard link, so writing it would change another file too";
    writeSync(fd, data);
    return undefined;
  } catch (err) {
    return `it could not be written (${codeOf(err)})`;
  } finally {
    closeSync(fd);
  }
}

export function* recordKindSteps(
  projectDir: string,
  name: string,
): Steps<"absent" | "file" | "other"> {
  const parts = [".hyperframes", ...name.split("/")];
  let path = projectDir;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    try {
      const stats = yield* lstatIfAny(path);
      if (!stats) return "absent";
      if (!(index === parts.length - 1 ? stats.isFile() : stats.isDirectory())) return "other";
    } catch {
      return "other";
    }
  }
  return "file";
}

export const recordKind = (projectDir: string, name: string) =>
  runSteps(recordKindSteps(projectDir, name));

export function recordFolder(projectDir: string, folder: string): string | null {
  return recordsDir(projectDir, `${folder.replaceAll("\\", "/")}/`, true);
}

export function projectFolder(projectDir: string, folder: string): string | null {
  const inside = relative(join(resolve(projectDir), ".hyperframes"), resolve(folder));
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    mkdirSync(folder, { recursive: true });
    return folder;
  }
  return recordFolder(projectDir, inside);
}

/** Deletes a record that is a plain file; false when there is none to delete. */
export function removeRecord(projectDir: string, name: string): boolean {
  const dir = recordsDir(projectDir, name);
  try {
    if (!dir || !lstatSync(join(dir, recordFile(name))).isFile()) return false;
    unlinkSync(join(dir, recordFile(name)));
    return true;
  } catch {
    return false;
  }
}
