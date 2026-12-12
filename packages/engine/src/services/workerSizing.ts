/**
 * How many capture workers `auto` picks, and why: the one rule the render uses, kept apart from the capture pool so an
 * app can size a render before starting it (the CLI exports it from `hyperframes/api`) without loading a browser.
 */
import { getHeapStatistics } from "v8";
import { ABSOLUTE_MAX_WORKERS } from "../utils/workerLimits.js";
import { DEFAULT_CONFIG, type EngineConfig } from "../config.js";
import { cpuBudget, getCgroupCpuLimit, getSystemTotalMb, usableCpuCount } from "./systemMemory.js";

export interface WorkerSizingConfig extends Partial<
  Pick<
    EngineConfig,
    "concurrency" | "coresPerWorker" | "minParallelFrames" | "largeRenderThreshold"
  >
> {
  /** Relative per-frame capture cost: above 1, a page that loads each Chrome worker more than a plain DOM
   * screenshot. Explicit --workers requests ignore it. */
  captureCostMultiplier?: number;
  /** CPU cores and browser memory one worker used at calibration, frames drawn. They only raise the contention cap. */
  measuredCoresPerWorker?: number;
  measuredBrowserRssMb?: number;
  /** macOS, hardware GPU, screenshot frames written to disk (not streamed through this process). */
  appleGpuDiskCapture?: boolean;
}

// System memory per parallel worker: a full Chrome process plus its share of parent frame buffering. The old 256 MB
// was ~6x under a measured capture RSS and let 16 and 24 GB hosts overcommit.
const MEMORY_PER_WORKER_MB = 1536;
/** Share of the machine's (or container's) memory the capture browsers may take together. */
const WORKER_MEMORY_SHARE = 0.5;
// Parent-process V8 heap the coordinator itself needs regardless of worker
// count (compile artifacts, puppeteer sessions, encoder state).
const HEAP_RESERVED_MB = 1024;
// Parent heap per worker, by --trace-gc in a 10 GB container (10-28): 21 MB on a short film, 228 MB on a 1080×1920
// video-heavy one (427 → 1,110 MB from 1 to 4 workers). 320 keeps 1.4× over that; `--workers N` still overrides.
const HEAP_PER_WORKER_MB = 320;
// The desktop app keeps the old figure: its 4,192 MB heap is where 5 workers ran out (#5149). A packaged app runs the
// CLI on its own plain Node, so it is known by the client tag it sets on every CLI call, or by Electron itself.
const DESKTOP_HEAP_PER_WORKER_MB = 640;
const inDesktopApp = () =>
  Boolean(process.versions.electron) || /^desktop\//.test(process.env.HYPERFRAMES_CLIENT ?? "");
// Apple-GPU disk capture measured ~15-25 MB parent heap per worker; 14 cores kept gaining to 8.
const APPLE_DISK_HEAP_PER_WORKER_MB = 128;
const APPLE_DISK_CORES_PER_WORKER = 1.75;
const APPLE_DISK_MAX_WORKERS = 8;
export const MIN_WORKERS = 1;

// `auto`'s upper bound: an eighth of the cores, 6 to 16. A fixed 6 left big hosts idle; the /8 leaves room for each
// worker's compositor and the shader-blend threads, both CPU-heavy.
function defaultSafeMaxWorkers(cpuCount: number): number {
  return Math.max(6, Math.min(16, Math.floor(cpuCount / 8)));
}
const MIN_FRAMES_PER_WORKER = 30;

/** Which constraint produced the final auto-sized worker count. */
export type WorkerSizingBound =
  | "explicit"
  | "too_few_frames"
  | "cpu"
  | "memory"
  | "frames"
  | "max_workers"
  | "min_parallel_floor"
  | "contention"
  | "heap";

/** Full provenance of a worker-sizing decision, in render telemetry, so "why N workers?" and "would the heap budget
 * have prevented this OOM?" are answered without a repro. */
export interface WorkerSizing {
  workers: number;
  boundBy: WorkerSizingBound;
  cpuBasedWorkers: number;
  memoryBasedWorkers: number;
  frameBasedWorkers: number;
  effectiveMaxWorkers: number;
  /**
   * How many workers the parent process's V8 heap can feed (see
   * HEAP_PER_WORKER_MB); auto sizing never exceeds it.
   */
  heapBasedWorkers: number;
  /** V8 `heap_size_limit` for the parent process, MB. */
  heapLimitMb: number;
  totalMemoryMb: number;
  cpuCount: number;
  captureCostMultiplier: number;
  /** true when the chosen count exceeds the heap budget (only an explicit request can). */
  exceedsHeapAdvisory: boolean;
}

/** The machine a sizing is for. The render reads its own (readWorkerMachine); an app sizing a render it is about to
 * start passes what it knows of the machine that will run it. */
export interface WorkerMachine {
  /** CPUs this process may use (usableCpuCount). */
  cpuCount: number;
  totalMemoryMb: number;
  /** V8 `heap_size_limit` of the process that coordinates the capture, MB. */
  heapLimitMb: number;
  /** Whole-or-fractional CPUs a container quota allows, or null without one. */
  cpuQuota: number | null;
}

/** This process's own machine, as a render sizes itself. */
export function readWorkerMachine(): WorkerMachine {
  return {
    cpuCount: usableCpuCount(),
    // Total memory, not free: macOS reports misleadingly low freemem() because it caches files in reclaimable
    // "inactive" memory.
    totalMemoryMb: getSystemTotalMb(),
    heapLimitMb: Math.round(getHeapStatistics().heap_size_limit / (1024 * 1024)),
    cpuQuota: getCgroupCpuLimit(),
  };
}

/** The auto worker count with its full provenance (calculateOptimalWorkers returns only `.workers`), for `machine`:
 * this process's own unless one is passed. Each branch records which constraint bound. */
// fallow-ignore-next-line complexity
export function computeWorkerSizing(
  totalFrames: number,
  requested?: number,
  config?: WorkerSizingConfig,
  machine: WorkerMachine = readWorkerMachine(),
): WorkerSizing {
  const { cpuCount, totalMemoryMb, heapLimitMb, cpuQuota } = machine;
  const appleDisk = config?.appleGpuDiskCapture === true;
  const heapBasedWorkers = Math.max(
    1,
    Math.floor(
      (heapLimitMb - HEAP_RESERVED_MB) /
        (appleDisk
          ? APPLE_DISK_HEAP_PER_WORKER_MB
          : inDesktopApp()
            ? DESKTOP_HEAP_PER_WORKER_MB
            : HEAP_PER_WORKER_MB),
    ),
  );
  // A CPU quota (docker --cpus) bounds workers at its whole CPUs: at 3.5, 3 beat 2 and 4 (johnny, 10-28).
  const cpuBasedWorkers = Math.max(
    1,
    cpuQuota === null ? cpuCount - 2 : Math.min(cpuCount - 2, Math.floor(cpuQuota)),
  );
  const memoryBasedWorkers = Math.max(
    1,
    Math.floor((totalMemoryMb * WORKER_MEMORY_SHARE) / MEMORY_PER_WORKER_MB),
  );
  const frameBasedWorkers = Math.floor(totalFrames / MIN_FRAMES_PER_WORKER);
  const captureCostMultiplier = Math.max(1, config?.captureCostMultiplier ?? 1);

  const base = {
    cpuBasedWorkers,
    memoryBasedWorkers,
    frameBasedWorkers,
    heapBasedWorkers,
    heapLimitMb,
    totalMemoryMb,
    cpuCount,
    captureCostMultiplier,
  };
  const finish = (workers: number, boundBy: WorkerSizingBound, effectiveMaxWorkers: number) => ({
    workers,
    boundBy,
    effectiveMaxWorkers,
    ...base,
    exceedsHeapAdvisory: workers > heapBasedWorkers,
  });

  if (requested !== undefined) {
    return finish(
      Math.max(MIN_WORKERS, Math.min(ABSOLUTE_MAX_WORKERS, requested)),
      "explicit",
      ABSOLUTE_MAX_WORKERS,
    );
  }

  // Resolve effective values: config overrides → DEFAULT_CONFIG fallback.
  const effectiveMaxWorkers = (() => {
    const concurrency = config?.concurrency ?? DEFAULT_CONFIG.concurrency;
    if (concurrency !== "auto") {
      return Math.max(MIN_WORKERS, Math.min(ABSOLUTE_MAX_WORKERS, Math.floor(concurrency)));
    }
    return appleDisk
      ? Math.max(defaultSafeMaxWorkers(cpuCount), APPLE_DISK_MAX_WORKERS)
      : defaultSafeMaxWorkers(cpuCount);
  })();
  const configuredCoresPerWorker = config?.coresPerWorker ?? DEFAULT_CONFIG.coresPerWorker;
  const effectiveCoresPerWorker =
    appleDisk && configuredCoresPerWorker === DEFAULT_CONFIG.coresPerWorker
      ? APPLE_DISK_CORES_PER_WORKER
      : configuredCoresPerWorker;
  const effectiveMinParallelFrames = config?.minParallelFrames ?? DEFAULT_CONFIG.minParallelFrames;
  const effectiveLargeRenderThreshold =
    config?.largeRenderThreshold ?? DEFAULT_CONFIG.largeRenderThreshold;

  if (totalFrames < MIN_FRAMES_PER_WORKER * 2) {
    return finish(1, "too_few_frames", effectiveMaxWorkers);
  }

  const optimal = Math.min(cpuBasedWorkers, memoryBasedWorkers, frameBasedWorkers);
  const optimalBound: WorkerSizingBound =
    optimal === cpuBasedWorkers ? "cpu" : optimal === memoryBasedWorkers ? "memory" : "frames";
  const minWorkersForJob = totalFrames >= effectiveMinParallelFrames ? 2 : MIN_WORKERS;
  let finalWorkers = Math.max(minWorkersForJob, Math.min(effectiveMaxWorkers, optimal));
  let boundBy: WorkerSizingBound =
    finalWorkers === optimal
      ? optimalBound
      : finalWorkers === effectiveMaxWorkers && effectiveMaxWorkers < optimal
        ? "max_workers"
        : "min_parallel_floor";

  // Adaptive scaling: cap workers for large or expensive renders to prevent
  // CPU contention. Each Chrome process (with SwiftShader) is CPU-heavy; too
  // many concurrent captures can starve the compositor and surface as CDP
  // protocol timeouts. Scale proportionally to CPU count and composition cost.
  const weightedFrames = totalFrames * captureCostMultiplier;
  const contentionThreshold = Math.max(
    effectiveMinParallelFrames,
    Math.floor(effectiveLargeRenderThreshold / 3),
  );
  if (totalFrames >= effectiveLargeRenderThreshold || weightedFrames >= contentionThreshold) {
    const weightedCoresPerWorker = effectiveCoresPerWorker * captureCostMultiplier;
    // Cost can't tell one thread from every core, so a page that measured few cores gets back workers it took away.
    const cpuScaledMax = Math.max(
      MIN_WORKERS,
      Math.floor(cpuCount / weightedCoresPerWorker),
      workersWithinMemory(
        Math.ceil(
          cpuBudget(cpuCount, cpuQuota) / Math.max(1, config?.measuredCoresPerWorker ?? Infinity),
        ),
        config?.measuredBrowserRssMb,
        totalMemoryMb,
      ),
    );
    if (finalWorkers > cpuScaledMax) {
      finalWorkers = cpuScaledMax;
      boundBy = "contention";
    }
  }

  if (finalWorkers > heapBasedWorkers) {
    finalWorkers = heapBasedWorkers;
    boundBy = "heap";
  }

  return finish(finalWorkers, boundBy, effectiveMaxWorkers);
}

export function calculateOptimalWorkers(
  totalFrames: number,
  requested?: number,
  config?: WorkerSizingConfig,
): number {
  return computeWorkerSizing(totalFrames, requested, config).workers;
}

/** Workers whose browsers fit the memory share, at the RSS one browser measured with the page loaded. */
export function workersWithinMemory(
  requested: number,
  browserRssMb: number | undefined,
  totalMemoryMb: number = getSystemTotalMb(),
): number {
  if (browserRssMb === undefined || browserRssMb <= 0) return requested;
  const fit = Math.floor((totalMemoryMb * WORKER_MEMORY_SHARE) / browserRssMb);
  return Math.max(MIN_WORKERS, Math.min(requested, fit));
}
