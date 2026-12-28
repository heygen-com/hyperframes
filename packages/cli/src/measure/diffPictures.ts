import { lstatSync, readdirSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";

function checkCells(path: string) {
  const folder = lstatSync(path, { throwIfNoEntry: false });
  if (!folder) return false;
  if (
    !folder.isDirectory() ||
    readdirSync(path, { withFileTypes: true }).some(
      (entry) => !entry.isFile() || !/^worst-\d{2,}-(?:cell|original|yours)\.png$/.test(entry.name),
    )
  )
    throw new Error(
      "The worst-cells output folder contains other files or is not a regular directory.",
    );
  return true;
}

export function publishDiffPictures(stage: string, dir: string, sheet: string | undefined) {
  const cells = join(dir, "worst-cells");
  const fresh = join(stage, "worst-cells");
  const previous = join(stage, "previous");
  const target = join(dir, "worst.jpg");
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing && !existing.isFile())
    throw new Error("The worst.jpg output is not a regular file.");
  const hadCells = checkCells(cells);
  if (hadCells) renameSync(cells, previous);
  let installed = false;
  try {
    renameSync(fresh, cells);
    installed = true;
    if (sheet) renameSync(sheet, target);
    else if (existing) unlinkSync(target);
  } catch (error) {
    if (installed) renameSync(cells, fresh);
    if (hadCells && !lstatSync(cells, { throwIfNoEntry: false })) renameSync(previous, cells);
    throw error;
  }
  if (hadCells && checkCells(previous)) rmSync(previous, { recursive: true });
  return { cells, target };
}
