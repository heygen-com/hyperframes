import { writeFileSync } from "node:fs";

/** Shard `shard` of `shards` (1-based): longest first onto the lightest shard by `seconds(item)`, ties by `id`. */
export function packByTime(items, shard, shards, seconds) {
  const bins = Array.from({ length: shards }, () => ({ items: [], seconds: 0 }));
  for (const item of [...items].sort(
    (a, b) => seconds(b) - seconds(a) || a.id.localeCompare(b.id),
  )) {
    const lightest = bins.reduce((min, bin) => (bin.seconds < min.seconds ? bin : min));
    lightest.items.push(item);
    lightest.seconds += seconds(item);
  }
  return bins[shard - 1].items;
}

/** Writes `seconds` (id -> measured runs) to `url` as JSON, each id's median to 0.1 s, ids sorted. */
export function writeMedianTimings(seconds, url) {
  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  };
  const timings = Object.fromEntries(
    [...seconds]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, s]) => [id, +median(s).toFixed(1)]),
  );
  writeFileSync(url, `${JSON.stringify(timings, null, 2)}\n`);
}
