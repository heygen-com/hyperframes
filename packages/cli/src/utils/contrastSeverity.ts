// Held (failing at 2+ sampled times, or a single-sample run) is an error; one moment, like a fade, is a warning.
export function contrastFailureHeld<T extends { time: number; wcagAA: boolean }>(
  entries: readonly T[],
  elementKey: (entry: T) => string,
): (entry: T) => boolean {
  const sampledTimes = new Set(entries.map((entry) => entry.time)).size;
  const failureSamples = new Map<string, Set<number>>();
  for (const entry of entries) {
    if (entry.wcagAA) continue;
    const key = elementKey(entry);
    const times = failureSamples.get(key) ?? new Set<number>();
    times.add(entry.time);
    failureSamples.set(key, times);
  }
  return (entry) => sampledTimes < 2 || (failureSamples.get(elementKey(entry))?.size ?? 0) >= 2;
}
