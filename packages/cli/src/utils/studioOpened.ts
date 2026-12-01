import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { hyperframesConfigDir } from "./configDir.js";
import { readRecordFile, writeRecordFile } from "./recordFile.js";

/**
 * Which project folders have already had Studio opened in a browser on this machine.
 *
 * An agent's background preview opens Studio once per folder, so a person finds the editor, and
 * after that only hands over the link: a window that comes to the front on every restart pulls
 * the person away from what they are doing.
 */
const openedFile = () => hyperframesConfigDir("studio-opened.json");

const isTimestamp = (value: unknown): value is string => typeof value === "string";

const folderKey = (projectDir: string): string => {
  try {
    return realpathSync(projectDir);
  } catch {
    return resolve(projectDir);
  }
};

export function studioOpenedBefore(projectDir: string): boolean {
  return folderKey(projectDir) in readRecordFile(openedFile(), isTimestamp);
}

/** Best effort: an unwritable config folder only means Studio may open once more. */
export function recordStudioOpened(projectDir: string, at = new Date()): void {
  const opened = readRecordFile(openedFile(), isTimestamp);
  writeRecordFile(openedFile(), { ...opened, [folderKey(projectDir)]: at.toISOString() });
}

/**
 * Whether a background preview opens the browser. `--open`/`--no-open` and `--browser-path`
 * are the caller's choice; with none of them it opens only the first time for the folder.
 */
export function backgroundPreviewOpens(options: {
  open: boolean | undefined;
  browserPath: string | undefined;
  openedBefore: boolean;
}): boolean {
  if (options.open !== undefined) return options.open;
  if (options.browserPath) return true;
  return !options.openedBefore;
}
