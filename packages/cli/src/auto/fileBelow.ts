import { realpathSync } from "node:fs";
import path from "node:path";

type PlatformPath = typeof path;
type RealPath = (file: string) => string;

const ROOTED = /^[\\/]/;
const WINDOWS_DRIVE_OR_FILE_STREAM_MARK = ":";
const PARENT_FIRST = /^\.\.(?:[\\/]|$)/;
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³]|conin\$|conout\$)(?:\..*)?$/i;

function isBelow(root: string, file: string, paths: PlatformPath = path): boolean {
  const from = paths.relative(paths.resolve(root), paths.resolve(file));
  return !!from && !PARENT_FIRST.test(from) && !paths.isAbsolute(from);
}

/** A name read from note or kit text as a file under root, or null for any rooted, drive, share or device name. */
export function fileBelow(root: string, given: string, paths: PlatformPath = path): string | null {
  const name = given.trim();
  if (!name || ROOTED.test(name) || name.includes("\u0000")) return null;
  if (name.includes(WINDOWS_DRIVE_OR_FILE_STREAM_MARK)) return null;
  if (name.split(/[\\/]/).some((part) => DEVICE_NAME.test(part.trim()))) return null;
  const file = paths.resolve(root, name);
  return isBelow(root, file, paths) ? file : null;
}

export function realBelow(
  root: string,
  file: string,
  paths: PlatformPath = path,
  real: RealPath = realpathSync,
): boolean {
  try {
    return isBelow(real(root), real(file), paths);
  } catch {
    return false;
  }
}

/** fileBelow, then the same test on real paths, so a link under root that leads out of it is refused. */
export function realFileBelow(
  root: string,
  given: string,
  paths: PlatformPath = path,
  real: RealPath = realpathSync,
): string | null {
  const file = fileBelow(root, given, paths);
  return file && realBelow(root, file, paths, real) ? file : null;
}
