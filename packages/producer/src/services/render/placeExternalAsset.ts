import { copyFileSync, linkSync, realpathSync, rmSync, statSync } from "node:fs";
import { cannotHardLink } from "@hyperframes/core/atomic-file";
import { isPathInside } from "../../utils/paths.js";

type Link = (existingPath: string, newPath: string) => void;

function sameFile(a: string, b: string): boolean {
  try {
    const one = statSync(a, { bigint: true });
    const other = statSync(b, { bigint: true });
    return one.dev === other.dev && one.ino === other.ino;
  } catch {
    return false;
  }
}

function downloadedByThisRender(source: string, downloadsDir: string): boolean {
  try {
    return isPathInside(realpathSync(source), realpathSync(downloadsDir));
  } catch {
    return false;
  }
}

/**
 * Put one external asset at `target`, beside the compiled page. A file this render downloaded gets a second name there, so the
 * work folder holds its bytes once; any other file, or a volume that refuses a hard link, gets a copy.
 */
export function placeExternalAsset(
  source: string,
  target: string,
  downloadsDir: string,
  link: Link = linkSync,
): void {
  if (sameFile(source, target)) return;
  rmSync(target, { force: true });
  if (downloadedByThisRender(source, downloadsDir)) {
    try {
      link(realpathSync(source), target);
      return;
    } catch (error) {
      if (!cannotHardLink(error)) throw error;
    }
  }
  copyFileSync(source, target);
}
