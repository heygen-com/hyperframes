import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { packByTime } from "../../studio/tests/packByTime.mjs";

const SECONDS: Record<string, number> = JSON.parse(
  readFileSync(new URL("./cliTimings.json", import.meta.url), "utf8"),
) as Record<string, number>;

const DEFAULT_SERIAL_SECONDS = 5;
const DEFAULT_UNIT_SECONDS = 0.3;

const isSerial = (spec: TestSpecification) =>
  (spec.project.config as { fileParallelism?: boolean }).fileParallelism === false;

export const cliSeconds = (id: string, serial = false) =>
  SECONDS[id] ?? (serial ? DEFAULT_SERIAL_SECONDS : DEFAULT_UNIT_SECONDS);

export const fileId = (root: string, moduleId: string) =>
  posix.relative(root.replaceAll("\\", "/"), moduleId.replaceAll("\\", "/"));

/**
 * Packs serial (`chrome`, `spawn`) and parallel (`unit`) projects independently by measured CI time,
 * and starts the slowest files first when unshuffled so long files do not create a single-core tail.
 */
export class CliTimeSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard!;
    const root = this.ctx.config.root;
    const tag = (spec: TestSpecification) => ({ spec, id: fileId(root, spec.moduleId) });
    const serial = files.filter(isSerial).map(tag);
    const parallel = files.filter((f) => !isSerial(f)).map(tag);
    return [
      ...packByTime(parallel, index, count, (t) => cliSeconds(t.id, false)).map((t) => t.spec),
      ...packByTime(serial, index, count, (t) => cliSeconds(t.id, true)).map((t) => t.spec),
    ];
  }

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { shuffle, seed } = this.ctx.config.sequence;
    if (shuffle) {
      let state = seed >>> 0;
      const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32;
      const out = [...files];
      for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [out[i], out[j]] = [out[j]!, out[i]!];
      }
      return out;
    }
    const root = this.ctx.config.root;
    const order = (f: TestSpecification) => f.project.config.sequence.groupOrder;
    return [...files].sort((a, b) => {
      const groupDiff = order(a) - order(b);
      if (groupDiff !== 0) return groupDiff;
      const aId = fileId(root, a.moduleId);
      const bId = fileId(root, b.moduleId);
      return cliSeconds(bId, isSerial(b)) - cliSeconds(aId, isSerial(a)) || aId.localeCompare(bId);
    });
  }
}
