import { createStagingDir } from "@hyperframes/core/atomic-file";
import { compareFiles, unchangedFile } from "@hyperframes/core/file-id";
import { removeTreeBestEffort } from "@hyperframes/core/remove-tree";
import {
  openSync,
  closeSync,
  writeFileSync,
  fstatSync,
  lstatSync,
  readFileSync,
  unlinkSync,
  type BigIntStats,
} from "node:fs";
import { basename, extname, join } from "node:path";
import { rememberSavedFile } from "../utils/savedThisRun.js";

function numbered(dir: string, page: string, copy: number): string {
  const ext = extname(page);
  const suffix = copy === 1 ? "" : ` (${copy})`;
  return join(dir, basename(page, ext) + suffix + ext);
}

function savePage(path: string, data: Buffer): BigIntStats {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, data);
    const saved = fstatSync(fd, { bigint: true });
    rememberSavedFile(path);
    return saved;
  } finally {
    closeSync(fd);
  }
}

function removeUnchangedPages(created: Map<string, BigIntStats>): void {
  for (const [path, saved] of created) {
    const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (
      current?.ctimeNs === saved.ctimeNs &&
      compareFiles(saved, current) === "same" &&
      unchangedFile(saved, current)
    ) {
      unlinkSync(path);
    }
  }
}

function publish(pages: string[], targets: string[]): boolean {
  if (targets.some((path) => lstatSync(path, { throwIfNoEntry: false }))) return false;
  const created = new Map<string, BigIntStats>();
  try {
    for (const [index, page] of pages.entries()) {
      const target = targets[index]!;
      created.set(target, savePage(target, readFileSync(page)));
    }
    return true;
  } catch (error) {
    removeUnchangedPages(created);
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

// Stage once so a collision on the last page changes the name of the entire set.
export async function writeSheetSet<T extends Record<keyof T, string[]>>(
  dir: string,
  render: (stage: string) => Promise<T>,
): Promise<T> {
  const stage = createStagingDir(dir, ".sheets-");
  try {
    const result = await render(stage);
    const groups: string[][] = Object.values(result);
    const pages = groups.flat();
    if (new Set(pages).size !== pages.length) throw new Error("Duplicate sheet name");
    for (let copy = 1; ; copy++) {
      const targets = pages.map((page) => numbered(dir, page, copy));
      if (!publish(pages, targets)) continue;
      let offset = 0;
      for (const group of groups) {
        for (let i = 0; i < group.length; i++) group[i] = targets[offset++]!;
      }
      return result;
    }
  } finally {
    removeTreeBestEffort(stage);
  }
}
