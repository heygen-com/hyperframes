import { linkSync, lstatSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { cannotHardLink, toWin32LongPath } from "@hyperframes/core/atomic-file";
import { quotedFilePath } from "@hyperframes/core/terminal-text";
import {
  HLS_AUDIO_PLAYLIST,
  HLS_MASTER_PLAYLIST,
  HLS_VIDEO_PLAYLIST,
  MIXED_AUDIO_FILENAME,
} from "@hyperframes/engine";
import { formatExportFrameName } from "../../utils/exportFrameName.js";

export type DirectoryFormat = "hls" | "png-sequence";

function outputName(format: DirectoryFormat, name: string): boolean {
  if (format === "hls") {
    return (
      name === HLS_MASTER_PLAYLIST ||
      name === HLS_VIDEO_PLAYLIST ||
      name === HLS_AUDIO_PLAYLIST ||
      /^(?:audio|video)_(?:\d{5}|[1-9]\d{5,})\.ts$/.test(name)
    );
  }
  if (name === MIXED_AUDIO_FILENAME) return true;
  const frame = /^frame_(\d+)\.png$/.exec(name);
  return (
    !!frame && Number(frame[1]) > 0 && name === formatExportFrameName(Number(frame[1]) - 1, "png")
  );
}

function directoryEntries(dir: string, format: DirectoryFormat) {
  const folder = lstatSync(toWin32LongPath(dir), { throwIfNoEntry: false });
  if (!folder || folder.isSymbolicLink()) return null;
  if (!folder.isDirectory()) throw new Error(`Expected an output folder at ${quotedFilePath(dir)}`);
  const kept: { name: string; file: boolean }[] = [];
  const previous: string[] = [];
  for (const entry of readdirSync(toWin32LongPath(dir), { withFileTypes: true })) {
    if (!outputName(format, entry.name)) kept.push({ name: entry.name, file: entry.isFile() });
    else if (!entry.isFile())
      throw new Error(
        `Cannot replace ${quotedFilePath(join(dir, entry.name))} with an export file.`,
      );
    else previous.push(entry.name);
  }
  return { kept, previous };
}

export function checkDirectoryOutput(dir: string, format: DirectoryFormat) {
  directoryEntries(dir, format);
}

function assertNameFree(path: string) {
  if (lstatSync(toWin32LongPath(path), { throwIfNoEntry: false }))
    throw new Error(`A new file already exists at ${quotedFilePath(path)}.`);
}

function linkKeptFile(from: string, to: string) {
  const source = toWin32LongPath(from);
  try {
    linkSync(source, toWin32LongPath(to));
  } catch (error) {
    if (!cannotHardLink(error)) throw error;
    assertNameFree(to);
    return false;
  }
  unlinkSync(source);
  return true;
}

export function restoreDirectoryFiles(
  backup: string,
  destination: string,
  format: DirectoryFormat,
  rename: (from: string, to: string) => void,
) {
  try {
    const entries = directoryEntries(backup, format);
    if (!entries) return;
    const { kept, previous } = entries;
    let holding: string | undefined;
    for (const { name, file } of kept) {
      const from = join(backup, name);
      const to = join(destination, name);
      assertNameFree(to);
      if (!file) {
        rename(from, to);
        continue;
      }
      // A writer may still have the old folder open. Unlink only a private name.
      holding ??= mkdtempSync(toWin32LongPath(join(backup, "kept-")));
      const saved = join(holding, name);
      rename(from, saved);
      if (!linkKeptFile(saved, to)) rename(saved, to);
    }
    if (holding) rmdirSync(holding);
    // Never recursively remove the old folder. A writer may have added a file during the moves.
    for (const name of previous) unlinkSync(toWin32LongPath(join(backup, name)));
    rmdirSync(toWin32LongPath(backup));
  } catch (cause) {
    throw new Error(
      `Export published. Could not restore all files. Remaining files are in ${quotedFilePath(backup)}.`,
      { cause },
    );
  }
}
