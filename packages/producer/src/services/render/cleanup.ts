/** Error-detail construction shared by render failure paths. */

import { lstatSync, readdirSync, rmSync } from "node:fs";
import { freemem } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { toWin32LongPath } from "@hyperframes/core/atomic-file";
import { type SubTimelineWaitOutcome } from "@hyperframes/engine";
import type { HdrDiagnostics, RenderJob } from "../renderOrchestrator.js";
import { defaultLogger, type ProducerLogger } from "../../logger.js";
import { normalizeErrorMessage } from "../../utils/errorMessage.js";
import type { RenderObservabilitySummary } from "./observability.js";
import type { MissingPathFacts } from "./missingPath.js";

/**
 * Build the `RenderJob.errorDetails` shape downstream consumers (SSE,
 * sync `/render` response, queue introspection) read on failure.
 */
export function buildRenderErrorDetails(input: {
  error: unknown;
  pipelineStartMs: number;
  lastBrowserConsole: string[];
  perfStages: Record<string, number>;
  hdrDiagnostics: HdrDiagnostics;
  observability?: RenderObservabilitySummary;
  subTimelineWait?: SubTimelineWaitOutcome;
  missingPath?: MissingPathFacts;
}): NonNullable<RenderJob["errorDetails"]> {
  const errorMessage = normalizeErrorMessage(input.error);
  const errorStack = input.error instanceof Error ? input.error.stack : undefined;
  return {
    message: errorMessage,
    stack: errorStack,
    elapsedMs: Date.now() - input.pipelineStartMs,
    freeMemoryMB: Math.round(freemem() / (1024 * 1024)),
    browserConsoleTail:
      input.lastBrowserConsole.length > 0 ? input.lastBrowserConsole.slice(-30) : undefined,
    perfStages: Object.keys(input.perfStages).length > 0 ? { ...input.perfStages } : undefined,
    hdrDiagnostics:
      input.hdrDiagnostics.videoExtractionFailures > 0 ||
      input.hdrDiagnostics.imageDecodeFailures > 0
        ? { ...input.hdrDiagnostics }
        : undefined,
    observability: input.observability,
    subTimelineWait: input.subTimelineWait,
    missingPath: input.missingPath,
  };
}

export function hasNonEmptyFile(filePath: string): boolean {
  try {
    const stat = lstatSync(toWin32LongPath(filePath));
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/**
 * Removes a render's own intermediate file or folder early, to save disk. Never throws: a sync client or scanner
 * can hold it, and the work dir's removal takes what is left. Returns false when something may still be there.
 */
export function removeIntermediate(path: string, log: ProducerLogger = defaultLogger): boolean {
  try {
    rmSync(toWin32LongPath(path), {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
    return true;
  } catch (error) {
    log.warn("[Render] could not remove an intermediate path; continuing", {
      path,
      error: normalizeErrorMessage(error),
    });
    return false;
  }
}

/** Remove everything in `workDir` (including its owner record) except `keepFilePath`. */
export function cleanWorkDirExcept(workDir: string, keepFilePath: string): void {
  if (resolve(dirname(keepFilePath)) !== resolve(workDir)) return;
  const keepName = basename(keepFilePath);
  let entries: string[];
  try {
    entries = readdirSync(toWin32LongPath(workDir));
  } catch {
    return;
  }
  for (const entry of entries) {
    const sameName =
      process.platform === "win32"
        ? entry.toLowerCase() === keepName.toLowerCase()
        : entry === keepName;
    if (sameName) continue;
    try {
      rmSync(toWin32LongPath(join(workDir, entry)), {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      });
    } catch {
      // Best-effort removal of sibling temp entries so the kept file and dispose() never fail.
    }
  }
}

export function appendPreservedVideoPath(error: unknown, videoOnlyPath: string): unknown {
  const suffix = ` (encoded video kept at ${videoOnlyPath})`;
  if (error instanceof Error) {
    if (!error.message.includes(videoOnlyPath)) {
      error.message = `${error.message}${suffix}`;
    }
    return error;
  }
  const text = String(error);
  return new Error(text.includes(videoOnlyPath) ? text : `${text}${suffix}`, { cause: error });
}
