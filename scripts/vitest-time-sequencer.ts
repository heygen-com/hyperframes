import { posix } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

export const relativeTestFileId = (root: string, moduleId: string): string =>
  posix.relative(root.replaceAll("\\", "/"), moduleId.replaceAll("\\", "/"));

export function packByMeasuredTime<T extends { id: string }>(
  items: readonly T[],
  index: number,
  count: number,
  seconds: (item: T) => number,
  startOffset = 0,
): T[] {
  if (count <= 1) return [...items];
  const loads = new Array<number>(count).fill(0);
  const buckets: T[][] = Array.from({ length: count }, () => []);
  const ordered = [...items].sort((a, b) => seconds(b) - seconds(a) || a.id.localeCompare(b.id));
  for (const item of ordered) {
    let target = startOffset % count;
    for (let step = 1; step < count; step++) {
      const candidate = (startOffset + step) % count;
      if ((loads[candidate] ?? 0) < (loads[target] ?? 0)) target = candidate;
    }
    buckets[target]?.push(item);
    loads[target] = (loads[target] ?? 0) + seconds(item);
  }
  return buckets[index - 1] ?? [];
}

const isSerialProject = (spec: TestSpecification): boolean =>
  (spec.project.config as { fileParallelism?: boolean }).fileParallelism === false;

const groupOrderOf = (spec: TestSpecification): number =>
  (spec.project.config.sequence as { groupOrder?: number } | undefined)?.groupOrder ?? 0;

function shuffleBySeed<T>(items: readonly T[], seed: number): T[] {
  let state = seed >>> 0;
  const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const current = out[i];
    const swap = out[j];
    if (current !== undefined && swap !== undefined) {
      out[i] = swap;
      out[j] = current;
    }
  }
  return out;
}

export function createTimeSequencer(
  secondsFor: (id: string, serial: boolean) => number,
): typeof BaseSequencer {
  return class TimeSequencer extends BaseSequencer {
    override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
      const shard = this.ctx.config.shard;
      if (!shard || shard.count <= 1) return files;
      const root = this.ctx.config.root;
      const toEntry = (spec: TestSpecification) => ({
        spec,
        id: relativeTestFileId(root, spec.moduleId),
      });
      const unit = files.filter((spec) => !isSerialProject(spec)).map(toEntry);
      const serial = files.filter(isSerialProject).map(toEntry);
      return [
        ...packByMeasuredTime(
          unit,
          shard.index,
          shard.count,
          (entry) => secondsFor(entry.id, false),
          0,
        ).map((entry) => entry.spec),
        ...packByMeasuredTime(
          serial,
          shard.index,
          shard.count,
          (entry) => secondsFor(entry.id, true),
          1,
        ).map((entry) => entry.spec),
      ];
    }

    override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
      const { shuffle, seed } = this.ctx.config.sequence;
      if (shuffle) return shuffleBySeed(files, seed);
      const root = this.ctx.config.root;
      return [...files].sort((a, b) => {
        const orderDiff = groupOrderOf(a) - groupOrderOf(b);
        if (orderDiff !== 0) return orderDiff;
        const idA = relativeTestFileId(root, a.moduleId);
        const idB = relativeTestFileId(root, b.moduleId);
        return (
          secondsFor(idB, isSerialProject(b)) - secondsFor(idA, isSerialProject(a)) ||
          idA.localeCompare(idB)
        );
      });
    }
  };
}
