import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { hyperframesConfigDir } from "./configDir.js";
import { readRecordFile, writeRecordFile } from "./recordFile.js";

/**
 * The project folders this user made here, by real path, kept in the CLI's config folder so a project folder cannot
 * list itself. The desktop app adds to `projects` too; `seededAt` marks the one-time start from older records.
 */
export const ownProjectsFile = () => hyperframesConfigDir("own-projects.json");

interface OwnProjects {
  saved: Record<string, unknown>;
  projects: Record<string, string>;
  writable: boolean;
}

const isTimestamp = (value: unknown): value is string => typeof value === "string";
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const folderKey = (projectDir: string): string => {
  try {
    return realpathSync.native(projectDir);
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

const OWN_PROJECTS_RULE_SINCE = Date.parse("2026-12-17T05:53:30Z");

const beforeRule = (time: number): boolean =>
  Number.isFinite(time) && time < OWN_PROJECTS_RULE_SINCE;

const changedBeforeRule = (path: string): boolean => {
  try {
    return beforeRule(statSync(path).mtimeMs);
  } catch {
    return false;
  }
};

/** Folders Studio opened, or outside files were approved for, by a CLI from before the list existed. */
function foldersSeenBefore(): string[] {
  const opened = readRecordFile(hyperframesConfigDir("studio-opened.json"), isTimestamp);
  const openedBefore = Object.entries(opened)
    .filter(([, at]) => beforeRule(Date.parse(at)))
    .map(([folder]) => folder);
  const approvalsFile = hyperframesConfigDir("outside-files.json");
  const approved = changedBeforeRule(approvalsFile)
    ? Object.keys(readRecordFile(approvalsFile, Array.isArray))
    : [];
  return [...openedBefore, ...approved].filter(isFolder);
}

function readList(): OwnProjects {
  let text: string;
  try {
    text = readFileSync(ownProjectsFile(), "utf-8");
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return { saved: {}, projects: {}, writable: missing };
  }
  let saved: unknown;
  try {
    saved = JSON.parse(text);
  } catch {
    saved = null;
  }
  if (!isObject(saved)) return { saved: {}, projects: {}, writable: false };
  const listed = isObject(saved.projects) ? saved.projects : {};
  const projects: Record<string, string> = {};
  for (const [path, at] of Object.entries(listed)) if (isTimestamp(at)) projects[path] = at;
  return { saved, projects, writable: true };
}

const write = (list: OwnProjects): boolean =>
  list.writable && writeRecordFile(ownProjectsFile(), { ...list.saved, projects: list.projects });

function readOwnProjects(): OwnProjects {
  const list = readList();
  if (!list.writable || isTimestamp(list.saved.seededAt)) return list;
  const at = new Date().toISOString();
  for (const folder of foldersSeenBefore()) list.projects[folderKey(folder)] ??= at;
  list.saved = { ...list.saved, seededAt: at };
  write(list);
  return list;
}

/** Runs the one-time seed now. Call it before writing a record the seed reads, so that record is never seeded. */
export function seedOwnProjects(): void {
  readOwnProjects();
}

export function isOwnProject(projectDir: string): boolean {
  return folderKey(projectDir) in readOwnProjects().projects;
}

/** False when the list could not be written, or is there but cannot be read. */
export function addOwnProject(projectDir: string, at = new Date()): boolean {
  const list = readOwnProjects();
  list.projects[folderKey(projectDir)] = at.toISOString();
  return write(list);
}
