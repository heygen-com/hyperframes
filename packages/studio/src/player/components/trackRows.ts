/** One row per key across a track's clips, in first-seen order; each lists the clips carrying it. */
export function rowsAcrossTrack<E, K, L>(
  elements: readonly E[],
  lanesOf: (element: E) => Iterable<readonly [K, L]>,
): Map<K, { element: E; lane: L }[]> {
  const rows = new Map<K, { element: E; lane: L }[]>();
  for (const element of elements) {
    for (const [key, lane] of lanesOf(element)) {
      const row = rows.get(key);
      if (row) row.push({ element, lane });
      else rows.set(key, [{ element, lane }]);
    }
  }
  return rows;
}
