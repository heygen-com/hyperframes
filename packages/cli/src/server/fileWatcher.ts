import { existsSync, lstatSync, readdirSync, watch, type Dirent, type FSWatcher } from "node:fs";
import { basename, dirname, join, normalize, relative, sep } from "node:path";
import { isAtomicTempPath } from "@hyperframes/core/atomic-file";
import { isProjectIgnoredDir } from "@hyperframes/core/project-folders";
import {
  affectsProjectSignature,
  listProjectFilesAsync,
  STUDIO_SIGNATURE_MANIFEST_PATHS,
} from "@hyperframes/studio-server";

export type FileChangeListener = (relativePath: string) => void;

export interface ProjectWatcher {
  addListener(fn: FileChangeListener): void;
  removeListener(fn: FileChangeListener): void;
  close(): void;
}

// A save reaches the preview QUIET_MS after the writes go quiet, but at most once per BURST_MS,
// so a checkout or a multi-file tool doesn't start a rebuild for every file.
const QUIET_MS = 30;
const BURST_MS = 300;
const FILE_CLOCK_SLACK_MS = 2000;

export function shouldWatchProjectFile(filename: string): boolean {
  if (!filename || isAtomicTempPath(filename)) return false;
  const parts = filename.split(/[\\/]+/);
  return !parts.some(isProjectIgnoredDir);
}

function isDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

const stampOf = (stat: { ctimeMs: number; mtimeMs: number; size: number }) =>
  `${stat.ctimeMs}-${stat.mtimeMs}-${stat.size}`;

/** Each project file as last reported, to find the changes whose notices Windows dropped. */
function trackReportedFiles(projectDir: string) {
  const startedAt = Date.now();
  const reported = new Map<string, string>();
  let deletionsUnnamedUntil = Number.POSITIVE_INFINITY;
  let unlistedFileMayBeGone = false;
  const listed = listProjectFilesAsync(projectDir).then((files) => {
    for (const file of files) {
      const path = normalize(file.path);
      const savedSinceStart = file.ctimeMs >= startedAt - FILE_CLOCK_SLACK_MS;
      if (!reported.has(path)) reported.set(path, savedSinceStart ? "unreported" : stampOf(file));
    }
    deletionsUnnamedUntil = Date.now() + FILE_CLOCK_SLACK_MS;
  });
  return {
    noteDropped() {
      if (Date.now() < deletionsUnnamedUntil) unlistedFileMayBeGone = true;
    },
    note(path: string) {
      let stamp = "";
      try {
        stamp = stampOf(lstatSync(join(projectDir, path)));
      } catch {
        // Gone, or held by another program: the next look reports it if it is there.
      }
      reported.set(path, stamp);
    },
    async unreported(): Promise<string[]> {
      await listed;
      const now = await listProjectFilesAsync(projectDir);
      const files = new Map(now.map((file) => [normalize(file.path), stampOf(file)]));
      const changed = [...files].filter(([path, stamp]) => reported.get(path) !== stamp);
      const gone = [...reported].filter(
        ([path, stamp]) => stamp && !files.has(path) && !existsSync(join(projectDir, path)),
      );
      const paths = [...changed, ...gone].map(([path]) => path);
      if (!unlistedFileMayBeGone) return paths;
      unlistedFileMayBeGone = false;
      deletionsUnnamedUntil = 0;
      return [".", ...paths];
    },
  };
}

// On Linux, Node's `recursive` watch arms inotify per file inode, so a file replaced by rename
// (an atomic save) is never reported again; a watch per directory reports children by name.
function watchProjectTree(
  projectDir: string,
  onChange: (relativePath: string) => void,
  onDropped: () => void,
): () => void {
  if (process.platform !== "linux") {
    const tree = watch(projectDir, { recursive: true }, (_event, filename) => {
      if (filename) onChange(filename.toString());
      // Windows sends one notice without a name for all it dropped when too many came at once.
      else onDropped();
    });
    // An async 'error' (e.g. EMFILE) with no listener would crash the process.
    tree.on("error", () => tree.close());
    return () => tree.close();
  }

  const directories = new Map<string, FSWatcher>();
  const unwatch = (dir: string) => {
    for (const [watched, watcher] of directories) {
      if (watched === dir || watched.startsWith(dir + sep)) {
        watcher.close();
        directories.delete(watched);
      }
    }
  };
  const watchDirectory = (dir: string, movedIn = false) => {
    if (directories.has(dir)) unwatch(dir);
    let watcher: FSWatcher;
    try {
      watcher = watch(dir, { persistent: true }, (event, name) => {
        if (!name) return;
        const path = join(dir, name.toString());
        onChange(relative(projectDir, path));
        if (event !== "rename") return;
        if (isDirectory(path)) descend(path, true);
        else unwatch(path);
      });
    } catch {
      // A directory can vanish during replacement; its parent reports its return.
      return;
    }
    watcher.on("error", () => unwatch(dir));
    directories.set(dir, watcher);
    walkChildren(dir, movedIn);
  };
  const walkChildren = (dir: string, movedIn: boolean) => {
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      // Gone before we could list it; its parent reports the removal.
    }
    for (const entry of entries) {
      const child = join(dir, entry.name);
      // A folder moved in brings files that never get an event of their own, and drops others.
      if (entry.isDirectory()) descend(child, movedIn);
      else if (movedIn) onChange(relative(projectDir, child));
    }
    if (movedIn && relative(projectDir, dir) === ".hyperframes") {
      for (const manifest of STUDIO_SIGNATURE_MANIFEST_PATHS) onChange(manifest);
    }
  };
  // `.hyperframes/` itself holds the two manifests the signature reads; nothing below it matters.
  const descend = (dir: string, movedIn = false) => {
    const rel = relative(projectDir, dir);
    if (shouldWatchProjectFile(rel) || rel === ".hyperframes") watchDirectory(dir, movedIn);
  };

  let parent: FSWatcher | null = null;
  try {
    parent = watch(dirname(projectDir), { persistent: true }, (event, name) => {
      if (event !== "rename" || name?.toString() !== basename(projectDir)) return;
      watchDirectory(projectDir);
      onChange(".");
    });
    parent.on("error", () => parent?.close());
  } catch {
    // The project can remain watchable even when its parent is not.
  }
  watchDirectory(projectDir);
  return () => {
    parent?.close();
    for (const watcher of directories.values()) watcher.close();
    directories.clear();
  };
}

export function createProjectWatcher(projectDir: string): ProjectWatcher {
  const listeners = new Set<FileChangeListener>();
  const pendingPaths = new Set<string>();
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let lastFlushAt = Number.NEGATIVE_INFINITY;
  let closeTree: (() => void) | null = null;

  const files = process.platform === "win32" ? trackReportedFiles(projectDir) : null;
  let dropped = false;
  let looking = false;

  const flush = () => {
    const changedPaths = [...pendingPaths];
    pendingPaths.clear();
    debounceTimer = null;
    lastFlushAt = Date.now();
    for (const changedPath of changedPaths) {
      files?.note(changedPath);
      for (const fn of listeners) fn(changedPath);
    }
    if (!files || !dropped || looking) return;
    dropped = false;
    looking = true;
    void files.unreported().then((paths) => {
      looking = false;
      if (!closeTree) return;
      for (const path of paths) pendingPaths.add(path);
      if (dropped || paths.length > 0) scheduleFlush();
    });
  };
  const scheduleFlush = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(flush, Math.max(QUIET_MS, lastFlushAt + BURST_MS - Date.now()));
  };

  try {
    closeTree = watchProjectTree(
      projectDir,
      (relativePath) => {
        // Studio's two manifests affect the signature despite the .hyperframes exclusion.
        // Admit them here; the reload listener still applies its own filter.
        if (
          !shouldWatchProjectFile(relativePath) &&
          !affectsProjectSignature(projectDir, join(projectDir, relativePath))
        ) {
          return;
        }
        pendingPaths.add(relativePath);
        scheduleFlush();
      },
      () => {
        dropped = true;
        files?.noteDropped();
        // A flood keeps sending these, so they never push back a save already waiting.
        if (!debounceTimer) scheduleFlush();
      },
    );
  } catch {
    // fs.watch may fail on some platforms — degrade gracefully (no auto-refresh)
  }

  return {
    addListener(fn) {
      listeners.add(fn);
    },
    removeListener(fn) {
      listeners.delete(fn);
    },
    close() {
      if (debounceTimer) clearTimeout(debounceTimer);
      pendingPaths.clear();
      closeTree?.();
      closeTree = null;
      listeners.clear();
    },
  };
}
