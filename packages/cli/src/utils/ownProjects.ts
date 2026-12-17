import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { hyperframesConfigDir } from "./configDir.js";
import { readRecordFile, writeRecordFile } from "./recordFile.js";

/** The project folders this user made here, kept in the CLI's config folder so a project folder cannot list itself. */
export const ownProjectsFile = () => hyperframesConfigDir("own-projects.json");

const isTimestamp = (value: unknown): value is string => typeof value === "string";

const folderKey = (projectDir: string): string => {
  try {
    return realpathSync(projectDir);
  } catch {
    return resolve(projectDir);
  }
};

const isFolder = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** Folders this user's CLI already worked on before the list existed: Studio opened them, or outside files were approved. */
function foldersSeenBefore(): string[] {
  const opened = readRecordFile(hyperframesConfigDir("studio-opened.json"), isTimestamp);
  const approved = readRecordFile(hyperframesConfigDir("outside-files.json"), Array.isArray);
  return [...Object.keys(opened), ...Object.keys(approved)].filter(isFolder);
}

function readOwnProjects(): Record<string, string> {
  const file = ownProjectsFile();
  if (existsSync(file)) return readRecordFile(file, isTimestamp);
  const at = new Date().toISOString();
  const seeded = Object.fromEntries(foldersSeenBefore().map((folder) => [folderKey(folder), at]));
  writeRecordFile(file, seeded);
  return seeded;
}

export function isOwnProject(projectDir: string): boolean {
  return folderKey(projectDir) in readOwnProjects();
}

/** False when the list could not be written. */
export function addOwnProject(projectDir: string, at = new Date()): boolean {
  const listed = readOwnProjects();
  return writeRecordFile(ownProjectsFile(), {
    ...listed,
    [folderKey(projectDir)]: at.toISOString(),
  });
}
