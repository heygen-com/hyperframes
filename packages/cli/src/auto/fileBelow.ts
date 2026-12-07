import path from "node:path";

type PlatformPath = typeof path;

const ROOTED_OR_DRIVE = /^[\\/]|:/;
const PARENT_FIRST = /^\.\.(?:[\\/]|$)/;
const DEVICE_NAME = /^(?:con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(?:\..*)?$/i;

export function isBelow(root: string, file: string, paths: PlatformPath = path): boolean {
  const from = paths.relative(paths.resolve(root), paths.resolve(file));
  return !!from && !PARENT_FIRST.test(from) && !paths.isAbsolute(from);
}

/** A name read from note or kit text as a file under root, or null for any rooted, drive, share or device name. */
export function fileBelow(root: string, given: string, paths: PlatformPath = path): string | null {
  const name = given.trim();
  if (!name || ROOTED_OR_DRIVE.test(name) || name.includes("\u0000")) return null;
  if (name.split(/[\\/]/).some((part) => DEVICE_NAME.test(part.trim()))) return null;
  const file = paths.resolve(root, name);
  return isBelow(root, file, paths) ? file : null;
}
