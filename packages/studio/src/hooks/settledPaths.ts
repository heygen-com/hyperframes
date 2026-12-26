const BATCH_MS = 100;
const FOLDER_WAITS_QUIET_TIMES = 5;

/** Reports changed paths once quiet, all due ones in one call. A folder waits for writes in it, up to a limit. */
export function createSettledPaths(quietMs: number, report: (paths: string[]) => void) {
  const waiting = new Map<string, { since: number; changed: number }>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const reportQuiet = () => {
    timer = undefined;
    const now = performance.now();
    const quiet: string[] = [];
    for (const [path, { changed }] of waiting) {
      if (now - changed < quietMs) {
        timer = setTimeout(reportQuiet, Math.max(BATCH_MS, changed + quietMs - now));
        break;
      }
      waiting.delete(path);
      quiet.push(path);
    }
    if (quiet.length > 0) report(quiet);
  };

  const touch = (path: string, now: number) => {
    const since = waiting.get(path)?.since ?? now;
    waiting.delete(path);
    waiting.set(path, { since, changed: now });
  };

  return {
    add(path: string) {
      const now = performance.now();
      touch(path, now);
      for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
        const folder = path.slice(0, end);
        const held = waiting.get(folder);
        if (held && now - held.since < FOLDER_WAITS_QUIET_TIMES * quietMs) touch(folder, now);
      }
      timer ??= setTimeout(reportQuiet, quietMs);
    },
    clear() {
      clearTimeout(timer);
      timer = undefined;
      waiting.clear();
    },
  };
}
