// fallow-ignore-file code-duplication
/**
 * Shared FFmpeg process runner.
 *
 * Extracts the repeated spawn-stderr-timeout-abort-close-error pattern
 * that appears across audioMixer and chunkEncoder into a single helper.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, type ChildProcess } from "child_process";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { ffmpegCwd } from "@hyperframes/parsers/ff-binaries";
import { getFfmpegBinary } from "./ffmpegBinaries.js";
import { ffmpegInputIndexes, withPublicOnlyProxy } from "./urlInput.js";
import { DroppedReadWatcher, retryDroppedReads } from "./droppedSourceRead.js";
import { ifMatchArgs, sourceRefusalWatcher, sourceRetryBudget } from "./sourceEtags.js";
import { trackChildProcess } from "./processTracker.js";
import { retrySpawnWhileLocked } from "./spawnLockRetry.js";
import {
  ManagedChildProcess,
  type ManagedChildProcessOutcome,
  type ManagedProcessTerminationReason,
} from "./managedChildProcess.js";

export interface RunFfmpegOptions {
  signal?: AbortSignal;
  /** Stop after this long without a higher frame count, output time or write to the output file (counted from spawn until one). */
  timeout?: number;
  onStderr?: (line: string) => void;
}

export interface RunFfmpegResult {
  success: boolean;
  exitCode: number | null;
  signal?: NodeJS.Signals | null;
  stderr: string;
  durationMs: number;
  terminationReason: ManagedProcessTerminationReason;
  failureReason?: "external_interruption";
  /** A linked file could not be read for now, after retries; set also for a run that exited 0 without the rest of it. */
  sourceReadDropped?: { stalledMs: number };
  error?: Error;
}

const FFMPEG_SIGTERM_EXIT_LINE = /^Exiting normally, received signal 15\.?\r?$/m;

/**
 * Return true only when ffmpeg was terminated from outside this managed call.
 *
 * FFmpeg handles SIGTERM itself and can therefore report exit code 255 with a
 * null Node signal. The exact terminal stderr line covers that case. Managed
 * abort/deadline/inactivity reasons always take precedence so our own SIGTERM
 * requests never become retryable lifecycle interruptions.
 */
export function isExternalFfmpegInterruption(
  result: Pick<RunFfmpegResult, "exitCode" | "signal" | "stderr" | "terminationReason">,
): boolean {
  if (result.terminationReason !== "exit" || result.exitCode === 0) return false;
  if (result.signal === "SIGTERM") return true;
  return result.exitCode === 255 && FFMPEG_SIGTERM_EXIT_LINE.test(result.stderr);
}

/** ffmpeg's stats line as it writes: frames encoded so far and seconds of output written. */
export interface FfmpegStats {
  frames?: number;
  seconds?: number;
}

/** Reads stderr chunks, which split stats lines anywhere, and reports each complete stats line. */
export function ffmpegStatsReader(onStats: (stats: FfmpegStats) => void): (chunk: string) => void {
  let rest = "";
  return (chunk) => {
    const lines = (rest + chunk).split(/[\r\n]/);
    rest = lines.pop() ?? "";
    for (const line of lines) {
      const frame = /frame=\s*(\d+)/.exec(line)?.[1];
      const time = /time=\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line);
      if (frame === undefined && !time) continue;
      onStats({
        frames: frame === undefined ? undefined : Number(frame),
        seconds: time
          ? Math.round((Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3])) * 100) /
            100
          : undefined,
      });
    }
  };
}

const DEFAULT_TIMEOUT = 300_000;

const DEFAULT_STDERR_TAIL_LINES = 15;

function formatWindowsFfmpegExit(exitCode: number | null): string | undefined {
  if (process.platform !== "win32" || exitCode === null) return undefined;
  if (exitCode === 3221225781 || exitCode === -1073741515) {
    const ffmpegPath = getFfmpegBinary();
    return (
      `[FFmpeg] Windows could not start "${ffmpegPath}": ` +
      "0xC0000135 (STATUS_DLL_NOT_FOUND). A required DLL could not be loaded. " +
      "Install a working 64-bit Windows FFmpeg build with all required runtime DLLs."
    );
  }
  if (exitCode === 3221225595 || exitCode === -1073741701) {
    return (
      "[FFmpeg] Windows could not start ffmpeg.exe (STATUS_INVALID_IMAGE_FORMAT). " +
      "The binary may be corrupted or the wrong architecture. Reinstall a 64-bit Windows FFmpeg build."
    );
  }
  if (exitCode === 3221225794 || exitCode === -1073741502) {
    return (
      "[FFmpeg] Windows failed while initializing ffmpeg.exe. " +
      "The binary may be corrupted, blocked, or missing runtime DLLs. Reinstall a 64-bit Windows FFmpeg build."
    );
  }
  return undefined;
}

/**
 * Build a user-facing error message for a failed ffmpeg invocation.
 *
 * Historically we reported only `FFmpeg exited with code N`, which is useless
 * for diagnosing encoder-options failures — a rejected `-preset` surfaces as a
 * bare `code -22` with no hint at which argument ffmpeg objected to. Including
 * the tail of stderr turns those into a one-line signal (e.g.
 * `Error applying encoder options: Invalid argument`) that tells the caller
 * exactly which option to fix.
 */
export function formatFfmpegError(
  exitCode: number | null,
  stderr: string,
  tailLines: number = DEFAULT_STDERR_TAIL_LINES,
): string {
  const tail = (stderr ?? "")
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .slice(-tailLines)
    .join("\n");
  if (exitCode === null) {
    return tail ? `[FFmpeg] ${tail}` : "[FFmpeg] process error";
  }
  const windowsMessage = formatWindowsFfmpegExit(exitCode);
  if (windowsMessage) {
    return tail ? `${windowsMessage}\nffmpeg stderr (tail):\n${tail}` : windowsMessage;
  }
  return tail
    ? `FFmpeg exited with code ${exitCode}\nffmpeg stderr (tail):\n${tail}`
    : `FFmpeg exited with code ${exitCode}`;
}

/** formatFfmpegError, led by the timeout when this process was killed for making no progress. */
export function describeFfmpegFailure(
  result: Pick<RunFfmpegResult, "exitCode" | "signal" | "stderr" | "terminationReason">,
  timeoutMs: number,
): string {
  const error = formatFfmpegError(result.exitCode, result.stderr);
  if (result.terminationReason === "inactivity") {
    return (
      `FFmpeg timed out after ${timeoutMs} ms without progress (ffmpegProcessTimeout, ` +
      `FFMPEG_PROCESS_TIMEOUT_MS). ${error}`
    );
  }
  if (result.exitCode !== null) return error;
  const signalOrRequestedStop =
    result.terminationReason === "exit" ? result.signal : result.terminationReason;
  return signalOrRequestedStop
    ? `FFmpeg ended without an exit code (${signalOrRequestedStop}). ${error}`
    : error;
}

function spawnFfmpeg(args: string[], env?: NodeJS.ProcessEnv): ChildProcess {
  // windowsHide: ffmpeg/ffprobe are console-subsystem binaries, so without
  // this Node opens a visible console window per spawn on Windows. A render
  // shells out dozens of times across parallel workers, which flashes a burst
  // of windows across the user's desktop. No-op on macOS and Linux.
  const ffmpeg = spawn(getFfmpegBinary(), args, {
    windowsHide: true,
    cwd: ffmpegCwd(),
    ...(env && { env }),
  });
  trackChildProcess(ffmpeg);
  return ffmpeg;
}

/** Moving an MP4's index to the front rewrites the file at an unchanged size and prints no stats. */
async function outputWrittenAtMs(args: string[]): Promise<number | undefined> {
  const output = args.at(-1);
  if (output === undefined) return undefined;
  const written = await stat(resolve(ffmpegCwd() ?? "", output)).catch(() => undefined);
  return written?.mtimeMs;
}

function succeeded(outcome: ManagedChildProcessOutcome): boolean {
  return outcome.reason === "exit" && outcome.exitCode === 0;
}

function toResult(outcome: ManagedChildProcessOutcome, stderr = outcome.stderr): RunFfmpegResult {
  const result: RunFfmpegResult = {
    success: succeeded(outcome),
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    stderr,
    durationMs: outcome.durationMs,
    terminationReason: outcome.reason,
    error: outcome.error,
  };
  if (isExternalFfmpegInterruption(result)) {
    result.failureReason = "external_interruption";
  }
  return result;
}

/** A run whose signal had already aborted starts no process. */
const ABORTED_BEFORE_START: RunFfmpegResult = {
  success: false,
  exitCode: null,
  signal: null,
  stderr: "",
  durationMs: 0,
  terminationReason: "abort",
};

const progressListener = new AsyncLocalStorage<() => void>();

/** Runs `work` with `onProgress` called each time an FFmpeg it starts writes a higher frame count or output time. */
export function withFfmpegProgress<T>(onProgress: () => void, work: () => Promise<T>): Promise<T> {
  return progressListener.run(onProgress, work);
}

export function runFfmpeg(args: string[], opts?: RunFfmpegOptions): Promise<RunFfmpegResult> {
  const onProgress = progressListener.getStore();
  const run = () =>
    retrySpawnWhileLocked(getFfmpegBinary(), () => runFfmpegAttempt(args, opts, onProgress));
  const retries = sourceRetryBudget(ffmpegInputIndexes(args).map((at) => args[at]!));
  if (!retries) return run();
  return retryDroppedReads(
    retries,
    run,
    (result) => result.sourceReadDropped?.stalledMs,
    opts?.signal,
  );
}

function runFfmpegAttempt(
  args: string[],
  opts: RunFfmpegOptions | undefined,
  onProgress: (() => void) | undefined,
): Promise<RunFfmpegResult> {
  if (opts?.signal?.aborted) return Promise.resolve({ ...ABORTED_BEFORE_START });
  return runFfmpegOnce(args, opts, onProgress);
}

function withIfMatch(args: string[]): string[] {
  const inputFlags = new Set(ffmpegInputIndexes(args).map((at) => at - 1));
  return args.flatMap((arg, at) =>
    inputFlags.has(at) ? [...ifMatchArgs(args[at + 1]!), arg] : arg,
  );
}

function markDroppedRead(
  result: RunFfmpegResult,
  inputs: readonly string[],
  drops: DroppedReadWatcher,
): RunFfmpegResult {
  if (!sourceRetryBudget(inputs)) return result;
  const stalledMs = drops.droppedAfterStall(result.stderr, result.success, result.durationMs);
  return stalledMs === undefined ? result : { ...result, sourceReadDropped: { stalledMs } };
}

async function runFfmpegOnce(
  callerArgs: string[],
  opts: RunFfmpegOptions | undefined,
  onProgress: (() => void) | undefined,
): Promise<RunFfmpegResult> {
  // With a restricted page network, a URL input not declared by the render reaches only public hosts.
  const args = withIfMatch(callerArgs);
  const inputAt = ffmpegInputIndexes(args);
  const inputs = inputAt.map((at) => args[at]!);
  const noteRefusal = sourceRefusalWatcher(inputs);
  const drops = new DroppedReadWatcher();
  const proxying = withPublicOnlyProxy(args, inputAt);
  const routed = proxying && (await proxying);
  let framesWritten = 0;
  let secondsWritten = 0;
  let managed: ManagedChildProcess | undefined;
  const readStats = ffmpegStatsReader(({ frames = 0, seconds = 0 }) => {
    if (frames <= framesWritten && seconds <= secondsWritten) return;
    framesWritten = Math.max(frames, framesWritten);
    secondsWritten = Math.max(seconds, secondsWritten);
    managed?.markActivity();
    onProgress?.();
  });
  try {
    managed = new ManagedChildProcess(spawnFfmpeg(routed?.args ?? args, routed?.env), {
      signal: opts?.signal,
      inactivityTimeoutMs: opts?.timeout ?? DEFAULT_TIMEOUT,
      lastOutputWriteAtMs: () => outputWrittenAtMs(args),
      onStderr: (chunk) => {
        readStats(chunk);
        noteRefusal?.(chunk);
        drops.read(chunk);
        opts?.onStderr?.(chunk);
      },
    });
    return markDroppedRead(toResult(await managed.wait()), inputs, drops);
  } finally {
    await routed?.close();
  }
}
