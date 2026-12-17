import { failCommand, failUsage, setCommandExitCode } from "../utils/commandResult.js";
import { defineCommand } from "../utils/defineCommand.js";
import type { Example } from "./_examples.js";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";

export const examples: Example[] = [
  ["Run benchmarks with default settings (3 runs)", "hyperframes benchmark"],
  ["Run 5 iterations per config", "hyperframes benchmark --runs 5"],
  ["Output results as JSON", "hyperframes benchmark --json"],
];
import { join } from "node:path";
import { resolveProject } from "../utils/project.js";
import { loadProducer } from "../utils/producer.js";
import { producerLogLevel, requestTraceLogs } from "../utils/traceLogs.js";
import { outsideAssetsAllowed } from "../utils/receivedRender.js";
import { c } from "../ui/colors.js";
import { formatBytes, formatDuration, errorBox } from "../ui/format.js";
import * as clack from "../ui/prompts.js";
import { withMeta } from "../utils/updateCheck.js";
import { fpsToFfmpegArg, terminalText } from "@hyperframes/core";

interface BenchmarkConfig {
  label: string;
  fps: import("@hyperframes/core").Fps;
  quality: "draft" | "standard" | "high";
  workers: number;
}

interface RunResult {
  elapsedMs: number;
  fileSize: number | null;
}

interface ConfigResult {
  config: BenchmarkConfig;
  runs: RunResult[];
  failures: number;
  avgTime: number | null;
  avgSize: number | null;
}

const FPS_30: import("@hyperframes/core").Fps = { num: 30, den: 1 };
const FPS_60: import("@hyperframes/core").Fps = { num: 60, den: 1 };
const DEFAULT_CONFIGS: BenchmarkConfig[] = [
  { label: "30fps \u00B7 draft \u00B7 2w", fps: FPS_30, quality: "draft", workers: 2 },
  { label: "30fps \u00B7 standard \u00B7 2w", fps: FPS_30, quality: "standard", workers: 2 },
  { label: "30fps \u00B7 high \u00B7 2w", fps: FPS_30, quality: "high", workers: 2 },
  { label: "30fps \u00B7 standard \u00B7 4w", fps: FPS_30, quality: "standard", workers: 4 },
  { label: "60fps \u00B7 standard \u00B7 4w", fps: FPS_60, quality: "standard", workers: 4 },
];

type Producer = Awaited<ReturnType<typeof loadProducer>>;

function parseRunsPerConfig(runs: string | undefined): number {
  const runsPerConfig = Number(runs ?? "3");
  if (!Number.isInteger(runsPerConfig) || runsPerConfig < 1 || runsPerConfig > 20) {
    errorBox("Invalid runs", `Got "${runs ?? "3"}". Must be an integer from 1 to 20.`);
    failUsage();
  }
  return runsPerConfig;
}

async function loadProducerOrFail(jsonOutput: boolean): Promise<Producer> {
  try {
    return await loadProducer();
  } catch {
    if (jsonOutput) {
      console.log(
        JSON.stringify({ error: "Producer module not available. Is the project built?" }),
      );
    } else {
      errorBox(
        "Producer module not available",
        "The rendering pipeline could not be loaded.",
        "Ensure @hyperframes/producer is built and linked.",
      );
    }
    failCommand();
  }
}

function average(values: number[]): number | null {
  return values.length > 0 ? values.reduce((sum, v) => sum + v, 0) / values.length : null;
}

interface BenchmarkRunContext {
  producer: Producer;
  projectDir: string;
  benchDir: string;
  runsPerConfig: number;
  jsonOutput: boolean;
  allowOutsideProjectAssets: boolean;
  logger: ReturnType<NonNullable<Producer["createConsoleLogger"]>> | undefined;
}

async function benchmarkConfig(
  config: BenchmarkConfig,
  ctx: BenchmarkRunContext,
): Promise<ConfigResult> {
  const { producer, runsPerConfig, logger } = ctx;
  const runs: RunResult[] = [];
  let failures = 0;

  const s = !ctx.jsonOutput ? clack.spinner() : undefined;
  s?.start(`Benchmarking ${config.label}...`);

  for (let i = 0; i < runsPerConfig; i++) {
    s?.message(`${config.label} — run ${i + 1}/${runsPerConfig}`);
    const outputPath = join(
      ctx.benchDir,
      `${config.label.replace(/[^a-zA-Z0-9]/g, "_")}_run${i}.mp4`,
    );

    try {
      const startTime = Date.now();
      const job = producer.createRenderJob({
        fps: config.fps,
        quality: config.quality,
        workers: config.workers,
        allowOutsideProjectAssets: ctx.allowOutsideProjectAssets,
        ...(logger ? { logger } : {}),
      });
      await producer.executeRenderJob(job, ctx.projectDir, outputPath);
      const elapsedMs = Date.now() - startTime;
      const fileSize = existsSync(outputPath) ? statSync(outputPath).size : null;
      runs.push({ elapsedMs, fileSize });
    } catch {
      failures++;
    }
  }

  s?.stop(`${config.label} — ${runs.length} runs${failures > 0 ? `, ${failures} failed` : ""}`);

  const avgTime = average(runs.filter((r) => r.elapsedMs > 0).map((r) => r.elapsedMs));
  const avgSize = average(runs.map((r) => r.fileSize).filter((s): s is number => s != null));
  return { config, runs, failures, avgTime, avgSize };
}

function printJsonResults(results: ConfigResult[]): void {
  console.log(
    JSON.stringify(
      withMeta({
        results: results.map((r) => ({
          config: r.config.label,
          // Emit fps in the on-the-wire form so the JSON payload is
          // round-trippable through `parseFps` (e.g. "30000/1001" stays
          // exact; integer fps stays integer).
          fps: fpsToFfmpegArg(r.config.fps),
          quality: r.config.quality,
          workers: r.config.workers,
          avgTimeMs: r.avgTime,
          avgSizeBytes: r.avgSize,
          failures: r.failures,
          runs: r.runs,
        })),
      }),
      null,
      2,
    ),
  );
}

function printResultsTable(results: ConfigResult[]): void {
  const configColWidth = 26;
  const timeColWidth = 10;
  const sizeColWidth = 10;

  const header =
    "   " +
    c.bold("Config".padEnd(configColWidth)) +
    c.bold("Time".padEnd(timeColWidth)) +
    c.bold("Size".padEnd(sizeColWidth));
  const separator = "   " + c.dim("\u2500".repeat(configColWidth + timeColWidth + sizeColWidth));

  console.log(header);
  console.log(separator);

  for (const result of results) {
    const timeStr = result.avgTime != null ? formatDuration(result.avgTime) : c.dim("failed");
    const sizeStr = result.avgSize != null ? formatBytes(result.avgSize) : c.dim("n/a");
    const failStr = result.failures > 0 ? c.warn(` (${result.failures} failed)`) : "";

    console.log(
      "   " +
        result.config.label.padEnd(configColWidth) +
        timeStr.padEnd(timeColWidth) +
        sizeStr.padEnd(sizeColWidth) +
        failStr,
    );
  }
}

function printSummary(results: ConfigResult[]): void {
  const successfulResults = results.filter((r) => r.avgTime != null);
  if (successfulResults.length > 0) {
    let fastest = successfulResults[0];
    for (const r of successfulResults) {
      if (fastest == null || r.avgTime == null) continue;
      if (fastest.avgTime == null || r.avgTime < fastest.avgTime) {
        fastest = r;
      }
    }

    if (fastest?.avgTime != null) {
      console.log("");
      console.log(
        c.success("\u25C7") +
          "  Fastest: " +
          c.accent(fastest.config.label) +
          c.dim(` (${formatDuration(fastest.avgTime)})`),
      );
    }
  } else {
    console.log("");
    console.log(
      c.error("\u2717") + "  All configurations failed. Ensure the rendering pipeline is set up.",
    );
  }

  console.log("");
}

export default defineCommand({
  meta: {
    name: "benchmark",
    description: "Render with preset fps/quality/worker configs and compare speed and file size",
  },
  args: {
    dir: { type: "positional", description: "Project directory", required: false },
    runs: { type: "string", description: "Number of runs per config", default: "3" },
    json: { type: "boolean", description: "Output results as JSON", default: false },
    debug: {
      type: "boolean",
      description: "Print the renderer's trace lines for each run (also HF_DEBUG_RENDER=1)",
      default: false,
    },
  },
  async run({ args }) {
    const runsPerConfig = parseRunsPerConfig(args.runs);
    const project = resolveProject(args.dir);
    const jsonOutput = args.json ?? false;

    // ── Temp output for benchmark renders ────────────────────────────────
    const benchDir = mkdtempSync(join(tmpdir(), "hyperframes-benchmark-"));
    const producer = await loadProducerOrFail(jsonOutput);

    // ── Print header ─────────────────────────────────────────────────────
    if (!jsonOutput) {
      console.log("");
      console.log(
        c.accent("\u25C6") +
          "  Benchmarking " +
          c.accent(terminalText(project.name)) +
          c.dim(` (${runsPerConfig} runs each)`),
      );
      console.log("");
    }

    // ── Run benchmarks ───────────────────────────────────────────────────
    const allowOutsideProjectAssets = outsideAssetsAllowed(
      project.dir,
      undefined,
      (line) => console.warn(c.warn(`  ${line}`)),
      { ownProjectsOnly: true },
    );
    const results: ConfigResult[] = [];
    // Each run's producer trace is noise in a benchmark table; --debug brings it back.
    requestTraceLogs({ debug: args.debug });
    const logger = producer.createConsoleLogger?.(producerLogLevel({ debug: args.debug }));
    const ctx: BenchmarkRunContext = {
      producer,
      projectDir: project.dir,
      benchDir,
      runsPerConfig,
      jsonOutput,
      allowOutsideProjectAssets,
      logger,
    };

    for (const config of DEFAULT_CONFIGS) {
      results.push(await benchmarkConfig(config, ctx));
    }

    rmSync(benchDir, { recursive: true, force: true });

    if (results.every((result) => result.runs.length === 0)) {
      setCommandExitCode(1);
    }

    if (jsonOutput) {
      printJsonResults(results);
      return;
    }
    printResultsTable(results);
    printSummary(results);
  },
});
