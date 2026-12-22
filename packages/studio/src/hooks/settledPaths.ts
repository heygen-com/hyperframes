type Waiting = { paths: Set<string>; timer: ReturnType<typeof setTimeout> };

const holds = (folder: string, path: string) => folder === "." || path.startsWith(`${folder}/`);
const related = (a: string, b: string) => a === b || holds(a, b) || holds(b, a);

/** Reports changed paths once they are quiet. A folder and what is in it wait together, so one change is one report. */
export function createSettledPaths(quietMs: number, report: (paths: string[]) => void) {
  const waiting = new Set<Waiting>();
  const take = (group: Waiting) => {
    clearTimeout(group.timer);
    waiting.delete(group);
    return group.paths;
  };
  return {
    add(path: string) {
      const paths = new Set([path]);
      for (const group of [...waiting]) {
        if (![...group.paths].some((other) => related(path, other))) continue;
        for (const other of take(group)) paths.add(other);
      }
      const group: Waiting = { paths, timer: setTimeout(() => report([...take(group)]), quietMs) };
      waiting.add(group);
    },
    clear() {
      waiting.forEach(take);
    },
  };
}
