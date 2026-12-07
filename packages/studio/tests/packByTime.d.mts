export function packByTime<T extends { id: string }>(
  items: T[],
  shard: number,
  shards: number,
  seconds: (item: T) => number,
): T[];
export function writeMedianTimings(seconds: Map<string, number[]>, url: URL): void;
