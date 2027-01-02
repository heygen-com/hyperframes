import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import {
  isSafePathOff,
  realpathOff,
  resolveExistingWithinProjectOff,
} from "@hyperframes/core/safe-path";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isPrivateProjectPath, pinnedAt } from "./safePath.js";

export { isSafePathOff };

// Null for any failure, as `existsSync` answers false: an unreadable folder stays "not found", never a refusal.
export const statOrNull = (path: string): Promise<Stats | null> => stat(path).catch(() => null);

export const folderGoneOff = (dir: string): Promise<boolean> =>
  stat(dir).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === "ENOENT" || error.code === "ENOTDIR",
  );

/** The real path, or for a missing path its nearest folder's plus the rest; throws for one that will not resolve. */
export async function realFilePathOff(filePath: string): Promise<string> {
  try {
    return await realpathOff(filePath);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    const dir = dirname(filePath);
    return dir === filePath ? filePath : join(await realFilePathOff(dir), basename(filePath));
  }
}

/** `realFilePath` off the event loop: any failure falls back to the nearest folder that resolves, never a throw. */
export const nearestRealPathOff = (filePath: string): Promise<string> =>
  realpathOff(filePath).catch(async () => {
    const dir = dirname(filePath);
    return dir === filePath ? filePath : join(await nearestRealPathOff(dir), basename(filePath));
  });

/** `pinProjectRecord` off the event loop. */
export async function pinProjectRecordOff(
  base: string,
  relativePath: string,
): Promise<string | null> {
  const checked = resolve(base, relativePath);
  if (!(await isSafePathOff(base, checked))) return null;
  return pinnedAt(base, await nearestRealPathOff(base), await nearestRealPathOff(checked));
}

export async function isPrivateProjectFileOff(
  projectDir: string,
  filePath: string,
): Promise<boolean> {
  const rel = (from: string, to: string) => relative(from, to).split(sep).join("/");
  if (isPrivateProjectPath(rel(projectDir, filePath))) return true;
  const unresolvable = null;
  const real = await Promise.all([realFilePathOff(projectDir), realFilePathOff(filePath)]).catch(
    () => unresolvable,
  );
  return real === unresolvable || isPrivateProjectPath(rel(real[0], real[1]));
}

export async function resolveExistingProjectFileOff(
  base: string,
  relativePath: string,
): Promise<string | null> {
  const file = await resolveExistingWithinProjectOff(base, relativePath);
  return file === null || (await isPrivateProjectFileOff(base, file)) ? null : file;
}

export async function resolveWithinProjectOff(
  base: string,
  relativePath: string,
): Promise<string | null> {
  const resolved = resolve(base, relativePath);
  if (!(await isSafePathOff(base, resolved))) return null;
  return (await isPrivateProjectFileOff(base, resolved)) ? null : resolved;
}
