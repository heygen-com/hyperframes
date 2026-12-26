import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { hyperframesConfigDir } from "./configDir.js";
import { seedOwnProjects } from "./ownProjects.js";
import { readRecordFile, writeRecordFile } from "./recordFile.js";

// A background preview opens Studio once per folder so the person finds it, then only hands over
// the link: a window jumping to the front on every restart pulls them off their work.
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

export function recordStudioOpened(projectDir: string, at = new Date()): void {
  seedOwnProjects();
  const opened = readRecordFile(openedFile(), isTimestamp);
  writeRecordFile(openedFile(), { ...opened, [folderKey(projectDir)]: at.toISOString() });
}

/** An explicit `--open`/`--no-open` or `--browser-path` wins over the first-time default. */
export function backgroundPreviewOpens(options: {
  open: boolean | undefined;
  browserPath: string | undefined;
  openedBefore: boolean;
}): boolean {
  if (options.open !== undefined) return options.open;
  if (options.browserPath) return true;
  return !options.openedBefore;
}
