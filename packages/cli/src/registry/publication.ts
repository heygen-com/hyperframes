import { lstatSync, chmodSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { mkdirWithinProject, realpath } from "@hyperframes/core";
import { renameWithRetry } from "@hyperframes/core/rename-retry";
import { createStagingDir } from "@hyperframes/core/atomic-file";

export { realProjectRoot as registryRoot } from "@hyperframes/core";

export function registryTargetPath(root: string, target: string): string {
  const parts = target.split(/[\\/]/);
  if (isAbsolute(target) || parts.some(unsafeSegment)) throw new Error(`Unsafe target "${target}"`);
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    if (lstatSync(path, { throwIfNoEntry: false })) path = realpath(path);
    assertContained(root, path);
  }
  return path;
}

function unsafeSegment(part: string): boolean {
  return (
    !part ||
    part === "." ||
    part === ".." ||
    /[<>:"|?*]/.test(part) ||
    Array.from(part).some((char) => char.charCodeAt(0) < 32) ||
    /[. ]$/.test(part) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
  );
}

function assertContained(root: string, path: string): void {
  const rel = relative(root, path);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Unsafe target outside registry destination: ${path}`);
  }
}

/** Ancestor directories are trusted against concurrent local replacement during publication. */
export function publishRegistryFile(
  root: string,
  target: string,
  bytes: Uint8Array | string,
  options?: {
    canReplace: (destination: string) => boolean;
    onPublished?: () => void;
    guard?: (destination: string, write: () => boolean) => void;
  },
): string | null {
  const path = registryTargetPath(root, target);
  mkdirWithinProject(root, dirname(path));
  const parent = realpath(dirname(path));
  assertContained(root, parent);
  const destination = resolve(parent, basename(path));
  const stage = createStagingDir(parent, ".hf-install-");
  try {
    const stagedFile = join(stage, "file");
    writeFileSync(stagedFile, bytes, { flag: "wx" });
    const previous = lstatSync(destination, { throwIfNoEntry: false });
    if (previous?.isFile()) chmodSync(stagedFile, previous.mode & 0o777);
    let published = false;
    const write = () => {
      renameWithRetry(stagedFile, destination, {
        rename(from, to) {
          if (options && !options.canReplace(to)) return;
          renameSync(from, to);
          published = true;
          options?.onPublished?.();
        },
      });
      return published;
    };
    if (!options?.guard) write();
    else if (options.canReplace(destination)) options.guard(destination, write);
    return published ? destination : null;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
