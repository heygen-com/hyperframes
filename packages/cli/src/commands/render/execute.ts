// fallow-ignore-file code-duplication
import { jsonFlagFile } from "../../utils/jsonFlag.js";
import {
  checkRenderOutput,
  checkRenderOutputs,
  plannedOutputIndexes,
  projectInputs,
} from "@hyperframes/core/projects";
import { existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import type { CanvasResolution, OutputResolutionIssueKind } from "@hyperframes/core";
import { PRORES_PROFILES, directorySizeBytes, resolveExtractCacheDir } from "@hyperframes/engine";
import { c } from "../../ui/colors.js";
import { errorBox, formatBytes } from "../../ui/format.js";
import { formatLintStartupMessage } from "../../utils/lintFormat.js";
import {
  hasDefinitiveEntryMismatch,
  lintProject,
  shouldBlockRender,
  type ProjectLintResult,
} from "../../utils/lintProject.js";
import { normalizeErrorMessage } from "../../utils/errorMessage.js";
import { makeOutputFolder } from "../../utils/outputFolder.js";
import { CliRuntimeError, failCommand, setCommandExitCode } from "../../utils/commandResult.js";
import {
  reportVariableIssues,
  resolveVariablesArg,
  validateVariablesAgainstProject,
} from "../../utils/variables.js";
import { trackRenderPreflightRejected } from "../../telemetry/events.js";
import { renderMachineResult } from "../../ui/renderResult.js";
import { applyRenderEnvironment, renderOutputDirectory, type RenderPlan } from "./plan.js";
import type { RenderOptions, SingleRenderResult } from "../render.js";
import type { RenderCancellationScope } from "../../utils/renderCancellation.js";
import { runRenderSetupWorker } from "../../utils/cancellableProcess.js";
import { outsideAssetsAllowedOrWarn } from "../../utils/renderOutsideFiles.js";

type RenderExecutor = (
  projectDir: string,
  outputPath: string,
  options: RenderOptions,
  cancellation?: RenderCancellationScope,
) => Promise<SingleRenderResult>;

type ResolutionPreflight = (
  compositionHtml: string,
  outputResolution: CanvasResolution | undefined,
  modes: { alphaRequested: boolean; hdrRequested: boolean; aspectAgnostic?: boolean },
) => Promise<{ message: string; kind: OutputResolutionIssueKind } | undefined>;

export interface RenderExecutionDependencies {
  renderDocker: RenderExecutor;
  renderLocal: RenderExecutor;
  checkResolution: ResolutionPreflight;
  acquireRenderSlot?: (plan: RenderPlan, signal?: AbortSignal) => Promise<() => void>;
}

// Exported only through render.ts so command tests can lock the user-facing guidance.
export function renderLintContinuationHint(lintErrors: number): string {
  return lintErrors === 0
    ? "  Continuing render despite lint warnings. Use --strict-all to block warnings."
    : "  Continuing render despite lint issues. Use --strict to block errors.";
}

function renderLintShouldAbort(
  strictErrors: boolean,
  strictAll: boolean,
  lintResult: ProjectLintResult,
  definitiveEntryMismatch: boolean,
): boolean {
  return (
    definitiveEntryMismatch ||
    shouldBlockRender(strictErrors, strictAll, lintResult.totalErrors, lintResult.totalWarnings)
  );
}

function checkVariableOutputs(
  plan: RenderPlan,
  variables: Record<string, unknown> | undefined,
  preparedBatch: import("../batchRender.js").PreparedBatchRender | undefined,
) {
  if (preparedBatch) {
    const { rows, batchPath, manifestPath } = preparedBatch;
    const sources = projectInputs(
      plan.project.dir,
      plan.entryFile,
      rows.map((row) => row.variables),
    );
    sources.push(batchPath);
    checkRenderOutput(manifestPath, "file", sources);
    checkRenderOutputs(
      rows.map((row) => row.outputPath),
      plan.format,
      sources,
    );
    return;
  }
  const jsonArg = plan.variablesArg ?? plan.variablesFileArg;
  if (jsonArg === undefined) return;
  const sources = projectInputs(plan.project.dir, plan.entryFile, [variables ?? {}]);
  const file = jsonFlagFile(jsonArg);
  if (file) sources.push(file);
  checkRenderOutput(plan.outputPath, plan.format, sources);
}

/** Execute a validated plan. Output and process lifecycle stay outside parsing. */
export async function executeRenderPlan(
  plan: RenderPlan,
  dependencies: RenderExecutionDependencies,
  cancellation?: RenderCancellationScope,
): Promise<void> {
  assertRenderActive(cancellation);
  applyRenderEnvironment(plan);

  let batchModule: typeof import("../batchRender.js") | undefined;
  let preparedBatch: import("../batchRender.js").PreparedBatchRender | undefined;
  if (plan.batchPath) {
    batchModule = await import("../batchRender.js");
    try {
      preparedBatch = batchModule.prepareBatchRender({
        batchPath: plan.batchPath,
        outputTemplate: plan.batchOutputTemplate,
        indexPath: plan.renderTarget,
        strictVariables: plan.strictVariables,
        quiet: plan.quiet || plan.batchJson,
        json: plan.batchJson,
      });
    } catch (error: unknown) {
      batchModule.exitBatchRenderInputError(error);
    }
  }

  const variables = plan.batchPath
    ? undefined
    : resolveVariablesArg(plan.variablesArg, plan.variablesFileArg);
  checkVariableOutputs(plan, variables, preparedBatch);
  if (!plan.batchPath) makeOutputFolder(renderOutputDirectory(plan));
  await runRenderLint(plan, lintProject, cancellation?.signal);
  assertRenderActive(cancellation);
  if (!plan.useDocker) await refuseLowDiskBeforeBrowserDownload(plan);
  const browserPath = plan.useDocker
    ? undefined
    : await ensureRenderBrowser(plan, cancellation?.signal);
  assertRenderActive(cancellation);
  await runResolutionPreflight(plan, dependencies.checkResolution);
  assertRenderActive(cancellation);

  const releaseSlot = await dependencies.acquireRenderSlot?.(plan, cancellation?.signal);
  try {
    assertRenderActive(cancellation);
    await executeHeldRender(plan, browserPath, variables, dependencies, cancellation, {
      batchModule,
      preparedBatch,
    });
  } finally {
    releaseSlot?.();
  }
}

async function executeHeldRender(
  plan: RenderPlan,
  browserPath: string | undefined,
  variables: RenderOptions["variables"],
  dependencies: RenderExecutionDependencies,
  cancellation: RenderCancellationScope | undefined,
  batch: {
    batchModule?: typeof import("../batchRender.js");
    preparedBatch?: import("../batchRender.js").PreparedBatchRender;
  },
): Promise<void> {
  const { batchModule, preparedBatch } = batch;
  if (plan.batchPath && batchModule && preparedBatch) {
    await executeBatchRender(
      plan,
      browserPath,
      batchModule,
      preparedBatch,
      dependencies,
      cancellation,
    );
    return;
  }

  reportSingleRenderNotes(plan, variables);
  const options = renderOptionsFromPlan(plan, browserPath, variables);
  const execute = plan.useDocker ? dependencies.renderDocker : dependencies.renderLocal;
  const result = await execute(plan.project.dir, plan.outputPath, options, cancellation);
  renderMachineResult(result, plan.effectiveQuiet);
}

function reportSingleRenderNotes(plan: RenderPlan, variables: RenderOptions["variables"]): void {
  if (variables && Object.keys(variables).length > 0) {
    const issues = validateVariablesAgainstProject(plan.renderTarget, variables);
    reportVariableIssues(issues, { strict: plan.strictVariables, quiet: plan.effectiveQuiet });
  }

  if (plan.proresProfile && !PRORES_PROFILES[plan.proresProfile].alpha && !plan.effectiveQuiet) {
    console.log(
      c.dim(`ProRes ${plan.proresProfile} has no alpha channel: transparent areas render black.`),
    );
  }
}

/**
 * The plan -> RenderOptions hop for a single render. Pure and exported so the
 * flags that cross it are pinned by a test: `--resume` / `--keep-segments`
 * were once dropped exactly here and nothing but a manual gate noticed.
 */
export function renderOptionsFromPlan(
  plan: RenderPlan,
  browserPath: string | undefined,
  variables: RenderOptions["variables"],
): RenderOptions {
  const options: RenderOptions = {
    fps: plan.fps,
    quality: plan.quality,
    authoringSkill: plan.authoringSkill,
    authoringSkillSource: plan.authoringSkillSource,
    authoringSkillInvalid: plan.invalidAuthoringSkill,
    hfEnvOverrides: plan.hfEnvOverrides,
    catalogUsage: plan.catalogUsage,
    format: plan.format,
    gifLoop: plan.gifLoop,
    gifFpsCapped: plan.gifFpsCapped,
    hlsSegmentSeconds: plan.hlsSegmentSeconds,
    workers: plan.workers,
    gpu: plan.useGpu,
    browserGpuMode: plan.browserGpuMode,
    hdrMode: plan.hdrMode,
    crf: plan.crf,
    vp9CpuUsed: plan.vp9CpuUsed,
    videoBitrate: plan.videoBitrate,
    keyframeIntervalSeconds: plan.keyframeIntervalSeconds,
    range: plan.range,
    proresProfile: plan.proresProfile,
    maxBitrate: plan.maxBitrate,
    bufferSize: plan.bufferSize,
    videoFrameFormat: plan.videoFrameFormat,
    chromaSubsampling: plan.chromaSubsampling,
    pageMotionBlur: plan.pageMotionBlur,
    quiet: plan.effectiveQuiet,
    browserPath,
    debug: plan.debug,
    resumeSegments: plan.resumeSegments,
    keepSegments: plan.keepSegments,
    bestEffort: plan.bestEffort,
    includeOutsideScripts: plan.includeOutsideScripts,
    refuseOutsideFiles: plan.refuseOutsideFiles ? true : undefined,
    variables,
    strictVariables: plan.strictVariables,
    strictMedia: plan.strictMedia,
    entryFile: plan.entryFile,
    outputResolution: plan.outputResolution,
    outputResolutionAspectAgnostic: plan.outputResolutionAspectAgnostic,
    outputResolutionRaw: plan.outputResolutionRaw,
    pageNavigationTimeoutMs: plan.pageNavigationTimeoutMs,
    protocolTimeout: plan.protocolTimeout,
    playerReadyTimeout: plan.playerReadyTimeout,
    exitAfterComplete: true,
    manageDeParallelRouterBreaker: true,
  };
  if (plan.useDocker) {
    options.pageSideCompositing = plan.pageSideCompositing;
    options.experimentalFastCapture = plan.experimentalFastCapture;
  }
  return options;
}

function assertRenderActive(cancellation?: RenderCancellationScope): void {
  cancellation?.checkAncestors();
  cancellation?.signal.throwIfAborted();
}

async function refuseLowDiskBeforeBrowserDownload(plan: RenderPlan): Promise<void> {
  const { checkDisk } = await import("../../browser/preflight.js");
  await (await import("../../browser/manager.js")).sweepKilledInstalls();
  const paths = new Set([tmpdir(), renderOutputDirectory(plan)]);
  const low = [...paths]
    .map((path) => ({ path, check: checkDisk(path) }))
    .filter(({ check }) => !check.ok);
  if (low.length === 0) return;
  for (const { path, check } of low) {
    const hint = [check.hint, extractCacheHint(path)].filter(Boolean).join(" ");
    errorBox(check.title ?? "Low disk space", check.detail, hint);
  }
  failCommand();
}

function extractCacheHint(lowPath: string): string | undefined {
  const { dir } = resolveExtractCacheDir();
  if (!dir || !existsSync(dir) || !onSameVolume(dir, lowPath)) return undefined;
  const bytes = directorySizeBytes(dir);
  if (bytes === 0) return undefined;
  return (
    `The extracted-frame cache holds ${formatBytes(bytes)} at ${dir}; ` +
    "`npx hyperframes clean` removes what no render used in the last hour."
  );
}

function onSameVolume(a: string, b: string): boolean {
  try {
    return statSync(a).dev === statSync(b).dev;
  } catch {
    return false;
  }
}

async function ensureRenderBrowser(plan: RenderPlan, signal?: AbortSignal): Promise<string> {
  const { ensureBrowser } = await import("../../browser/manager.js");
  let browserSpinner:
    | {
        start: (message?: string) => void;
        message: (message: string) => void;
        stop: (message?: string) => void;
      }
    | undefined;
  try {
    if (plan.effectiveQuiet) {
      return (await ensureBrowser({ preferManagedChrome: true, signal })).executablePath;
    }
    const clack = await import("../../ui/prompts.js");
    browserSpinner = clack.spinner();
    browserSpinner.start("Checking browser...");
    const info = await ensureBrowser({
      preferManagedChrome: true,
      signal,
      onProgress: (downloaded, total) => {
        if (total <= 0) return;
        const pct = Math.floor((downloaded / total) * 100);
        browserSpinner?.message(
          `Downloading Chrome... ${c.progress(pct + "%")} ${c.dim("(" + formatBytes(downloaded) + " / " + formatBytes(total) + ")")}`,
        );
      },
    });
    browserSpinner.stop(c.dim(`Browser: ${info.source}`));
    return info.executablePath;
  } catch (error: unknown) {
    browserSpinner?.stop(c.error("Browser not available"));
    if (signal?.aborted) signal.throwIfAborted();
    errorBox(
      "Chrome not found",
      normalizeErrorMessage(error),
      "Run: npx hyperframes browser ensure",
    );
    failCommand(1, undefined, "chrome_not_found");
  }
}

// fallow-ignore-next-line complexity
export async function runRenderLint(
  plan: RenderPlan,
  runLint: (projectDir: string, entryFile?: string) => Promise<ProjectLintResult> = lintProject,
  signal?: AbortSignal,
): Promise<void> {
  // lintProject's explicit-entry contract is an absolute source path;
  // entryFile remains project-relative for the producer.
  const explicitEntry = plan.entryFile ? plan.renderTarget : undefined;
  const lintResult =
    signal && runLint === lintProject
      ? await runRenderLintInOwnedProcess(plan.project.dir, explicitEntry, signal)
      : await runLint(plan.project.dir, explicitEntry);
  if (lintResult.totalErrors === 0 && lintResult.totalWarnings === 0) return;
  const definitiveEntryMismatch = hasDefinitiveEntryMismatch(lintResult);
  const willAbort = renderLintShouldAbort(
    plan.strictErrors,
    plan.strictAll,
    lintResult,
    definitiveEntryMismatch,
  );
  presentRenderLintFindings(lintResult, plan.effectiveQuiet, plan.lintVerbose || willAbort);
  if (willAbort) {
    const message = presentRenderLintAbort(lintResult, definitiveEntryMismatch);
    throw new CliRuntimeError(message, { presented: true });
  }
  presentRenderLintContinuation(plan, lintResult.totalErrors);
}

async function runRenderLintInOwnedProcess(
  projectDir: string,
  entryFile: string | undefined,
  signal: AbortSignal,
): Promise<ProjectLintResult> {
  return runRenderSetupWorker<ProjectLintResult>(
    "lint",
    { projectDir, entryFile },
    {
      signal,
      maxBufferBytes: 8 * 1024 * 1024,
    },
  );
}

function presentRenderLintFindings(
  lintResult: Awaited<ReturnType<typeof lintProject>>,
  quiet: boolean,
  lintVerbose: boolean,
): void {
  if (quiet) return;
  console.log("");
  for (const line of formatLintStartupMessage(
    lintResult,
    lintVerbose ? { kind: "verbose", options: { errorsFirst: true } } : { kind: "summary" },
  ))
    console.log(line);
}

function presentRenderLintAbort(
  lintResult: ProjectLintResult,
  definitiveEntryMismatch: boolean,
): string {
  const counts = `${lintResult.totalErrors} error(s), ${lintResult.totalWarnings} warning(s)`;
  const findings = lintResult.results.flatMap((entry) => entry.result.findings);
  const first = findings.find((finding) => finding.severity === "error") ?? findings[0];
  const message = definitiveEntryMismatch
    ? "Cannot render: the default index.html entry is blank."
    : `Cannot render: ${counts}. ${first ? `${first.code}: ${first.message}` : "Fix the project lint issues."} Run hyperframes lint for details.`;
  errorBox(message);
  return message;
}

function presentRenderLintContinuation(plan: RenderPlan, lintErrors: number): void {
  if (plan.effectiveQuiet) return;
  console.log(c.dim(renderLintContinuationHint(lintErrors)));
  console.log("");
}

async function runResolutionPreflight(
  plan: RenderPlan,
  checkResolution: ResolutionPreflight,
): Promise<void> {
  if (!plan.outputResolution) return;
  let issue: { message: string; kind: OutputResolutionIssueKind } | undefined;
  try {
    issue = await checkResolution(readFileSync(plan.renderTarget, "utf8"), plan.outputResolution, {
      alphaRequested:
        plan.format === "webm" || plan.format === "mov" || plan.format === "png-sequence",
      hdrRequested: plan.hdrMode === "force-hdr",
      aspectAgnostic: plan.outputResolutionAspectAgnostic,
    });
  } catch {
    // Unreadable input is surfaced by the render pipeline with full context.
  }
  if (!issue) return;
  trackRenderPreflightRejected({ kind: issue.kind });
  errorBox("Output resolution incompatible", issue.message);
  failCommand();
}

export function batchRowRenderOptions(
  plan: RenderPlan,
  browserPath: string | undefined,
): RenderOptions {
  const batchQuiet = plan.quiet || plan.batchJson;
  return {
    fps: plan.fps,
    quality: plan.quality,
    authoringSkill: plan.authoringSkill,
    authoringSkillSource: plan.authoringSkillSource,
    authoringSkillInvalid: plan.invalidAuthoringSkill,
    hfEnvOverrides: plan.hfEnvOverrides,
    catalogUsage: plan.catalogUsage,
    format: plan.format,
    gifLoop: plan.gifLoop,
    gifFpsCapped: plan.gifFpsCapped,
    hlsSegmentSeconds: plan.hlsSegmentSeconds,
    workers: plan.workers,
    gpu: plan.useGpu,
    browserGpuMode: plan.browserGpuMode,
    hdrMode: plan.hdrMode,
    crf: plan.crf,
    vp9CpuUsed: plan.vp9CpuUsed,
    videoBitrate: plan.videoBitrate,
    keyframeIntervalSeconds: plan.keyframeIntervalSeconds,
    range: plan.range,
    proresProfile: plan.proresProfile,
    maxBitrate: plan.maxBitrate,
    bufferSize: plan.bufferSize,
    videoFrameFormat: plan.videoFrameFormat,
    chromaSubsampling: plan.chromaSubsampling,
    pageMotionBlur: plan.pageMotionBlur,
    quiet: batchQuiet,
    browserPath,
    entryFile: plan.entryFile,
    outputResolution: plan.outputResolution,
    outputResolutionAspectAgnostic: plan.outputResolutionAspectAgnostic,
    outputResolutionRaw: plan.outputResolutionRaw,
    pageNavigationTimeoutMs: plan.pageNavigationTimeoutMs,
    protocolTimeout: plan.protocolTimeout,
    playerReadyTimeout: plan.playerReadyTimeout,
    debug: plan.debug,
    resumeSegments: plan.resumeSegments,
    keepSegments: plan.keepSegments,
    bestEffort: plan.bestEffort,
    includeOutsideScripts: plan.includeOutsideScripts,
    strictVariables: plan.strictVariables,
    strictMedia: plan.strictMedia,
    refuseOutsideFiles: plan.refuseOutsideFiles ? true : undefined,
    exitAfterComplete: false,
    throwOnError: true,
    skipFeedback: true,
    desktopHint: false,
    manageDeParallelRouterBreaker: plan.batchConcurrency <= 1,
  };
}

function outsideAssetsAllowedOnceForEveryRow(plan: RenderPlan): boolean {
  const leftOutMedia: string[] = [];
  const allowed = outsideAssetsAllowedOrWarn(
    plan.project.dir,
    plan.entryFile,
    plan.includeOutsideScripts,
    (line) => leftOutMedia.push(line),
  );
  if (plan.strictMedia && leftOutMedia.length > 0) {
    errorBox(
      "Render left out referenced media",
      leftOutMedia.join("\n"),
      "Run with --include-outside-files to bring those files into the render, or move them into the project.",
    );
    failCommand(1, undefined, "left_out_media");
  }
  return allowed;
}

async function executeBatchRender(
  plan: RenderPlan,
  browserPath: string | undefined,
  batchModule: typeof import("../batchRender.js"),
  preparedBatch: import("../batchRender.js").PreparedBatchRender,
  dependencies: RenderExecutionDependencies,
  cancellation?: RenderCancellationScope,
): Promise<void> {
  const batchQuiet = plan.quiet || plan.batchJson;
  const renderOptionsBase = batchRowRenderOptions(plan, browserPath);
  renderOptionsBase.refuseOutsideFiles ??= !outsideAssetsAllowedOnceForEveryRow(plan);
  const reserved = plannedOutputIndexes(
    [...preparedBatch.rows.map((row) => row.outputPath), preparedBatch.manifestPath],
    plan.format,
  );
  const manifest = await batchModule.runBatchRender({
    prepared: preparedBatch,
    concurrency: plan.batchConcurrency,
    failFast: plan.batchFailFast,
    quiet: batchQuiet,
    json: plan.batchJson,
    renderOne: (row) => {
      assertRenderActive(cancellation);
      const options: RenderOptions = {
        ...renderOptionsBase,
        variables: row.variables,
        reservedOutputIndexes: reserved(row.outputPath),
      };
      if (plan.useDocker) options.pageSideCompositing = plan.pageSideCompositing;
      const execute = plan.useDocker ? dependencies.renderDocker : dependencies.renderLocal;
      return execute(plan.project.dir, row.outputPath, options, cancellation);
    },
  });
  if (manifest.failed > 0) setCommandExitCode(1);
}
