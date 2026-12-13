import { posix } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import timings from "./browserTimings.json";
import { packByTime } from "./packByTime.mjs";

const SECONDS: Record<string, number> = timings;
const SORTED_SECONDS = Object.values(SECONDS).sort((a, b) => a - b);
const MEDIAN_SECONDS =
  SORTED_SECONDS.length === 0 ? 0 : SORTED_SECONDS[Math.floor(SORTED_SECONDS.length / 2)]!;
/** Measured seconds (browserTimings.json); unmeasured files use the median so new fast tests do not skew shards. */
export const browserSeconds = (id: string) => SECONDS[id] ?? MEDIAN_SECONDS;
/** A test file's id in browserTimings.json: its path from `root`, with / on every platform. */
export const fileId = (root: string, moduleId: string) =>
  posix.relative(root.replaceAll("\\", "/"), moduleId.replaceAll("\\", "/"));

/**
 * Files of a project that runs them one at a time make a shard as long as their sum, so they are packed by measured
 * time; the rest keep Vitest's even split.
 */
export class BrowserTimeSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard!;
    // Resolved on each project's config, though Vitest's ResolvedConfig type leaves it out.
    const timedBrowser = (f: TestSpecification) => {
      const cfg = f.project.config as { name?: string; fileParallelism?: boolean };
      return cfg.name === "browser" || cfg.fileParallelism === false;
    };
    const timed = files
      .filter(timedBrowser)
      .map((spec) => ({ spec, id: fileId(this.ctx.config.root, spec.moduleId) }));
    const rest = await super.shard(files.filter((f) => !timedBrowser(f)));
    return [
      ...rest,
      ...packByTime(timed, index, count, (t) => browserSeconds(t.id)).map((t) => t.spec),
    ];
  }

  // A custom sequencer replaces Vitest's shuffling one, and CI shuffles by seed to catch a test leaning on another.
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { shuffle, seed } = this.ctx.config.sequence;
    if (!shuffle) return super.sort(files);
    let state = seed >>> 0;
    const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    const out = [...files];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }
}
