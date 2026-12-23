const BATCH_MS = 100;

/** Reports changed paths once they are quiet, all that are due in one call. A folder is quiet once all in it is. */
export function createSettledPaths(quietMs: number, report: (paths: string[]) => void) {
  const lastChange = new Map<string, number>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const reportQuiet = () => {
    timer = undefined;
    const now = performance.now();
    const quiet: string[] = [];
    for (const [path, changed] of lastChange) {
      if (now - changed < quietMs) {
        timer = setTimeout(reportQuiet, Math.max(BATCH_MS, changed + quietMs - now));
        break;
      }
      lastChange.delete(path);
      quiet.push(path);
    }
    if (quiet.length > 0) report(quiet);
  };

  const touch = (path: string, now: number) => {
    lastChange.delete(path);
    lastChange.set(path, now);
  };

  return {
    add(path: string) {
      const now = performance.now();
      touch(path, now);
      for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
        const folder = path.slice(0, end);
        if (lastChange.has(folder)) touch(folder, now);
      }
      timer ??= setTimeout(reportQuiet, quietMs);
    },
    clear() {
      clearTimeout(timer);
      timer = undefined;
      lastChange.clear();
    },
  };
}
