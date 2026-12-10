import { posix } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import timings from "./engineTimings.json";

const SECONDS: Record<string, number> = timings;
const MEASURED = Object.values(SECONDS).sort((a, b) => a - b);
const DEFAULT_SECONDS = MEASURED.length ? MEASURED[Math.floor(MEASURED.length / 2)] : 1;

/** Measured seconds from engineTimings.json; unmeasured files default to the median. */
export const engineSeconds = (id: string): number => SECONDS[id] ?? DEFAULT_SECONDS;

/** Normalizes a test path relative to the package root using forward slashes. */
export const engineFileId = (root: string, moduleId: string): string =>
  posix.relative(root.replaceAll("\\", "/"), moduleId.replaceAll("\\", "/"));

/** Longest-processing-time bin packing across 1-based shard index of count. */
export function packByMeasuredTime<T extends { id: string }>(
  items: readonly T[],
  index: number,
  count: number,
  seconds: (item: T) => number,
): T[] {
  if (count <= 1) return [...items];
  const loads = new Array<number>(count).fill(0);
  const buckets: T[][] = Array.from({ length: count }, () => []);
  const ordered = [...items].sort((a, b) => seconds(b) - seconds(a) || a.id.localeCompare(b.id));
  for (const item of ordered) {
    let target = 0;
    for (let i = 1; i < count; i++) {
      if (loads[i] < loads[target]) target = i;
    }
    buckets[target].push(item);
    loads[target] += seconds(item);
  }
  return buckets[index - 1] ?? [];
}

const isSerialProject = (spec: TestSpecification): boolean =>
  (spec.project.config as { fileParallelism?: boolean }).fileParallelism === false;

const groupOrderOf = (spec: TestSpecification): number =>
  (spec.project.config.sequence as { groupOrder?: number } | undefined)?.groupOrder ?? 0;

/**
 * Balances unit and serial browser test projects separately by measured time across CI shards,
 * and starts slow files first within each groupOrder to reduce tail stragglers.
 */
export class EngineTimeSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (!shard || shard.count <= 1) return files;
    const root = this.ctx.config.root;
    const toEntry = (spec: TestSpecification) => ({ spec, id: engineFileId(root, spec.moduleId) });
    const unit = files.filter((spec) => !isSerialProject(spec)).map(toEntry);
    const serial = files.filter(isSerialProject).map(toEntry);
    const weight = (entry: { id: string }) => engineSeconds(entry.id);
    return [
      ...packByMeasuredTime(unit, shard.index, shard.count, weight).map((entry) => entry.spec),
      ...packByMeasuredTime(serial, shard.index, shard.count, weight).map((entry) => entry.spec),
    ];
  }

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    if (this.ctx.config.sequence.shuffle) return super.sort(files);
    const root = this.ctx.config.root;
    return [...files].sort((a, b) => {
      const orderDiff = groupOrderOf(a) - groupOrderOf(b);
      if (orderDiff !== 0) return orderDiff;
      const idA = engineFileId(root, a.moduleId);
      const idB = engineFileId(root, b.moduleId);
      return engineSeconds(idB) - engineSeconds(idA) || idA.localeCompare(idB);
    });
  }
}
