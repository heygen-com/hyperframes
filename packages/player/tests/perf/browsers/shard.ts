export type ShardSpec = { index: number; total: number };

export type ControlSpec = {
  name: string;
  fixture: string;
  media: string;
  n: number;
  rate: number;
  extra?: string;
};

// The same media played natively, without the player: separates browser decoder drops from runtime-caused ones.
export const CONTROLS: readonly ControlSpec[] = [
  { name: "grid-sample", fixture: "10-video-grid", media: "grid-sample", n: 10, rate: 1 },
  {
    name: "grid-sample-rate-1.03",
    fixture: "10-video-grid",
    media: "grid-sample",
    n: 10,
    rate: 1.03,
  },
  {
    name: "grid-sample-tick",
    fixture: "10-video-grid",
    media: "grid-sample",
    n: 10,
    rate: 1,
    extra: "&tick=1",
  },
  {
    name: "grid-sample-animate",
    fixture: "10-video-grid",
    media: "grid-sample",
    n: 10,
    rate: 1,
    extra: "&animate=scale",
  },
  {
    name: "grid-sample-translate",
    fixture: "10-video-grid",
    media: "grid-sample",
    n: 10,
    rate: 1,
    extra: "&animate=translate",
  },
  {
    name: "grid-sample-css",
    fixture: "10-video-grid",
    media: "grid-sample",
    n: 10,
    rate: 1,
    extra: "&animate=css",
  },
  { name: "16x1080", fixture: "heavy-16x1080", media: "h264-1080", n: 16, rate: 1 },
  { name: "alpha-webm", fixture: "heavy-alpha-webm", media: "alpha-vp9", n: 6, rate: 1 },
];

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

// Keep every decoder control on the same runner as its paired film; distribute any unpaired control evenly.
export function selectControlsForShard<T extends { fixture?: string }>(
  controls: readonly T[],
  shardFixtures: readonly string[],
  shard: ShardSpec | null,
  allFixtures: readonly string[],
): T[] {
  if (!shard || shard.total === 1) return [...controls];
  const allSet = new Set(allFixtures);
  const shardSet = new Set(shardFixtures);
  const paired = controls.filter(
    (control) => control.fixture !== undefined && allSet.has(control.fixture),
  );
  const unpaired = controls.filter(
    (control) => control.fixture === undefined || !allSet.has(control.fixture),
  );
  return [
    ...paired.filter((control) => shardSet.has(control.fixture!)),
    ...sliceForShard(unpaired, shard),
  ];
}
