/**
 * How `check` grades a WCAG AA contrast failure, shared so `validate` grades the
 * same text the same way: an error when the failure holds — the element fails
 * at two or more sampled times, or the run sampled only one time — and a warning
 * when it fails at a single moment, such as a fade passing through.
 */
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
