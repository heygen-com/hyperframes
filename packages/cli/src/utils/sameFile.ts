import { compareFiles } from "@hyperframes/core/file-id";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";

export function sameFile(out: string, file: string, foldMissingNames = true): boolean {
  if (existsSync(out) && existsSync(file)) {
    const match = compareFiles(statSync(out, { bigint: true }), statSync(file, { bigint: true }));
    if (match !== "unknown") return match === "same";
    // Some network shares report inode 0, which proves nothing; let the OS resolve the paths.
    return realpathSync.native(out) === realpathSync.native(file);
  }
  const realDir = (p: string) =>
    existsSync(dirname(p)) ? realpathSync.native(dirname(p)) : dirname(p);
  const name = (p: string) => (foldMissingNames ? basename(p).toLowerCase() : basename(p));
  return realDir(out) === realDir(file) && name(out) === name(file);
}
