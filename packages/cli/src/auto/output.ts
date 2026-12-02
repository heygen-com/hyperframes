// Every file Auto writes, in its work folder and in the project, is written here: a folder that comes from someone else
// may hold links at the names Auto writes, and a write must never follow one out of the folder it belongs to.
import { lstatSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { replaceFileAtomicallyAsync } from "@hyperframes/core/atomic-file";
import { isSafePath } from "@hyperframes/core/safe-path";
import { Refused } from "./refused.js";

/** Refuses `path` (a file or folder Auto writes) when a link on its way, or at the name itself, leads out of `root`. */
export function insideOrRefuse(root: string, path: string): string {
  if (!isSafePath(root, path))
    throw new Refused(
      `${path} is reached through a link that leads out of ${root}; Auto writes only inside it. Remove the link and run again.`,
    );
  return path;
}

/** A file Auto writes into the project: its folder refused through a link out of the project, the file written beside
 * its name and renamed over it, so a link at the name is replaced, never followed. */
export async function writeProjectFile(project: string, file: string, text: string): Promise<void> {
  insideOrRefuse(project, dirname(file));
  await replaceFileAtomicallyAsync(file, text);
}

/** The work folder before a step uses it: inside the project when it is under it, and holding no link at all. Auto
 * makes none, so one there came with the folder. */
export function checkWorkFolder(project: string, dir: string): void {
  const under = relative(resolve(project), resolve(dir));
  if (!under.startsWith("..") && !isAbsolute(under)) insideOrRefuse(project, dir);
  refuseLinksIn(dir);
}

/** Refuses a work folder that is, or holds, a link. */
export function refuseLinksIn(dir: string): void {
  const link = firstLink(dir);
  if (link)
    throw new Refused(
      `${link} is a link; an Auto work folder holds only what Auto writes. Remove it and run again.`,
    );
}

function firstLink(dir: string): string | null {
  const kind = lstatSync(dir, { throwIfNoEntry: false });
  if (!kind) return null;
  if (kind.isSymbolicLink()) return dir;
  if (!kind.isDirectory()) return null;
  for (const name of readdirSync(dir)) {
    const found = firstLink(join(dir, name));
    if (found) return found;
  }
  return null;
}
