export type ShardSpec = { index: number; total: number };

const SHARD_RE = /^([1-9]\d*)\/([1-9]\d*)$/;

export function parseShard(spec: string): ShardSpec {
  const match = SHARD_RE.exec(spec.trim());
  if (!match) throw new Error(`Invalid --shard "${spec}": expected "<index>/<total>" (1-based)`);
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index > total) {
    throw new Error(`Invalid --shard "${spec}": index must be between 1 and total`);
  }
  return { index, total };
}

export function sliceForShard<T>(items: readonly T[], shard: ShardSpec | null): T[] {
  if (!shard || shard.total === 1) return [...items];
  return items.filter((_, position) => position % shard.total === shard.index - 1);
}
