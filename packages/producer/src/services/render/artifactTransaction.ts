import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { checkRenderOutput, numberedOutput, recordExport } from "@hyperframes/core/projects";
import { toWin32LongPath } from "@hyperframes/core/atomic-file";
import { isWindowsHold } from "@hyperframes/core/rename-retry";
import { HLS_MASTER_PLAYLIST, HLS_VIDEO_PLAYLIST, renameWithRetry } from "@hyperframes/engine";
import { defaultLogger, type ProducerLogger } from "../../logger.js";
import { extractMediaMetadata } from "../../utils/ffprobe.js";
import { findMissingFrame, type MissingFrame } from "./missingFrame.js";
import type { RenderOutputFormat } from "./renderFormat.js";
import { removePreviousExport, type DirectoryFormat } from "./directoryOutput.js";
import type { RenderInputs } from "./renderInputs.js";
import { publishRefusedRename } from "./refusedRename.js";
import {
  TRANSACTION_BACKUP,
  createOwnedRenderDir,
  ensureFolder,
  removeTransactionDirectory,
} from "./renderDirOwner.js";

export type ArtifactKind = "file" | DirectoryFormat;

export interface ArtifactTransactionFileSystem {
  existsSync(path: string): boolean;
  renameSync(source: string, destination: string): void;
  rmSync(path: string, options: { recursive: true; force: true }): void;
  /** Another way to the final name for a finished film whose rename Windows refused; never replaces a file. */
  publishRefusedRename?: typeof publishRefusedRename;
}

const defaultFileSystem: ArtifactTransactionFileSystem = {
  existsSync: (path) => !!lstatSync(toWin32LongPath(path), { throwIfNoEntry: false }),
  renameSync: (source, destination) =>
    renameWithRetry(toWin32LongPath(source), toWin32LongPath(destination)),
  rmSync: (path, options) => rmSync(toWin32LongPath(path), options),
};

/**
 * Result returned by a duration probe over a single staged artifact.
 *
 * `durationSeconds` MUST be the probed value as a finite non-negative number.
 * `frames` is optional: when present it is compared against
 * `expectedFrames` to catch container-vs-stream duration drift (the multi-
 * worker encode case in #3395 reports a matching container duration but a
 * shorter frame count, so duration alone is not enough). Probe errors
 * throw — a probe that returns nothing the caller can compare is a probe
 * the validation gate cannot stand on.
 */
export interface ArtifactDurationProbeResult {
  durationSeconds: number;
  frames?: number;
  width?: number;
  height?: number;
}

/**
 * Pluggable probe used by `ArtifactTransaction.validate()` when the caller
 * passes `expectedDurationSeconds`. Default uses the producer's ffprobe
 * wrapper; tests inject a deterministic stub.
 *
 * A probe that cannot determine duration MUST throw rather than return a
 * zero — the caller's whole reason for asking is to detect a truncated
 * artifact, and a silent "0" is structurally indistinguishable from a
 * zero-duration container.
 */
export type ArtifactDurationProbe = (
  path: string,
  signal?: AbortSignal,
) => Promise<ArtifactDurationProbeResult>;

async function defaultArtifactDurationProbe(
  path: string,
  signal?: AbortSignal,
): Promise<ArtifactDurationProbeResult> {
  const meta = await extractMediaMetadata(path, { signal });
  // WebM and HLS can omit frame counts even when duration is available.
  // Keep that absence visible to validation; duration alone cannot prove
  // every expected frame is present.
  return {
    durationSeconds: meta.durationSeconds,
    frames: meta.frames,
    width: meta.width,
    height: meta.height,
  };
}

/**
 * Caller-supplied expectation for artifact validation. The transaction
 * still does the readable-non-empty check; this layer adds a duration /
 * frame-count comparison against the values the pipeline already held.
 *
 * `expectedDurationSeconds` is required for the probe comparison. `fps` and
 * `expectedFrames` are optional; when both are present, frame-count is
 * checked too, which catches the multi-worker encode failure mode where
 * container duration is reported correctly but the decoded stream is shorter.
 *
 * `toleranceSeconds` defaults to a single frame at `fps` (or 20 ms when fps
 * is unknown) so that a normal container-level last-frame rounding does not
 * trip the gate. Multi-frame drops beyond that tolerance still fail.
 *
 * `probeTarget` / `requiredFiles` exist for directory artifacts. A `"file"`
 * artifact is its own probe target; a directory has no single one, so an HLS
 * output names its video playlist (`probeTarget: "video.m3u8"`) and the files
 * that must be present (`requiredFiles: ["master.m3u8"]`). Without
 * `probeTarget`, an `expectedFrames` value instead checks the top-level PNG
 * frame files. Directory artifacts without either keep their historical
 * readable-non-empty check.
 */
export interface ArtifactValidationExpectation {
  expectedDurationSeconds: number;
  fps?: number;
  expectedFrames?: number;
  /** The output size the render was asked for; a route that ignores it must not publish. */
  expectedWidth?: number;
  expectedHeight?: number;
  toleranceSeconds?: number;
  /** Path relative to the staging directory to run the duration probe against. */
  probeTarget?: string;
  /** Paths relative to the staging directory that must exist as non-empty files. */
  requiredFiles?: readonly string[];
}

/**
 * The per-format expectation the render pipeline hands `validate()`, or
 * `undefined` when the format has nothing probeable.
 *
 * - `png-sequence`: count exported PNG frames without a duration probe.
 *   `expectedDurationSeconds` is carried by the shared expectation but is
 *   unused for this directory format.
 * - `gif`: no expectation. The GIF encoder writes `outputPath` itself without a
 *   frame-accurate duration the pipeline could compare against.
 * - `hls`: the directory's `video.m3u8` is the probe target and `master.m3u8`
 *   must exist. `expectedFrames` is passed through but is inert — ffprobe
 *   reports no frame count through the hls demuxer — so duration carries the
 *   gate.
 * - everything else: the staged file itself, duration + frame count.
 */
export function buildArtifactExpectation(input: {
  outputFormat: RenderOutputFormat;
  durationSeconds: number;
  fps: number;
  expectedFrames: number | undefined;
  width?: number;
  height?: number;
}): ArtifactValidationExpectation | undefined {
  if (input.outputFormat === "gif") return undefined;
  if (!Number.isFinite(input.durationSeconds) || input.durationSeconds <= 0) return undefined;
  const expectation: ArtifactValidationExpectation = {
    expectedDurationSeconds: input.durationSeconds,
    fps: input.fps,
    expectedFrames: input.expectedFrames,
    expectedWidth: input.width,
    expectedHeight: input.height,
  };
  if (input.outputFormat !== "hls") return expectation;
  return {
    ...expectation,
    probeTarget: HLS_VIDEO_PLAYLIST,
    requiredFiles: [HLS_MASTER_PLAYLIST],
  };
}

const WINDOWS_PATH_LIMIT = 259;
const TRANSACTION_SUFFIX = ".hf-transaction-";
const TRANSACTION_RANDOM_LEN = 6;
const SHORT_TRANSACTION_STEM = "hf";

function transactionStem(parent: string, name: string, rawStem: string): string {
  const overhead =
    parent.length + 1 + 1 + TRANSACTION_SUFFIX.length + TRANSACTION_RANDOM_LEN + 1 + name.length;
  const maxStem = WINDOWS_PATH_LIMIT - overhead;
  if (rawStem.length <= maxStem) return rawStem;
  if (maxStem < SHORT_TRANSACTION_STEM.length) return SHORT_TRANSACTION_STEM;
  const trimmed = rawStem
    .slice(0, maxStem)
    .replace(/[\uD800-\uDBFF]$/, "")
    .replace(/[. ]+$/, "");
  return trimmed || SHORT_TRANSACTION_STEM;
}

function createSiblingTransactionDirectory(destination: string): string {
  const parent = dirname(destination);
  ensureFolder(parent);
  const name = basename(destination);
  const extension = extname(destination);
  const rawStem = extension ? basename(destination, extension) : name;
  const stem = transactionStem(parent, name, rawStem);
  // mkdtemp reserves the directory atomically and creates it with private
  // permissions. Keeping it beside the destination preserves same-filesystem
  // rename semantics without exposing predictable files in a shared temp dir.
  return createOwnedRenderDir(join(parent, `.${stem}${TRANSACTION_SUFFIX}`));
}

function assertReadableNonEmptyFile(path: string): void {
  // Validate the opened object, not a pathname checked before opening it.
  // The descriptor pins the file across validation and closes the TOCTOU gap
  // between lstat(path) and open(path).
  const fd = openSync(toWin32LongPath(path), "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) {
      throw new Error(`Render artifact is not a non-empty file: ${path}`);
    }
    readSync(fd, Buffer.allocUnsafe(1), 0, 1, 0);
  } finally {
    closeSync(fd);
  }
}

function collectDirectoryFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(toWin32LongPath(directory), { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  visit(root);
  return files;
}

/**
 * Default tolerance for the duration check: one frame at the job fps, or
 * 20 ms when fps is unknown. A normal container-level last-frame rounding
 * sits inside this window; multi-frame truncations (#3395: 326 frames /
 * 11 s) fall outside it.
 */
function durationToleranceSeconds(expected: ArtifactValidationExpectation): number {
  if (expected.toleranceSeconds !== undefined) return expected.toleranceSeconds;
  const fps = expected.fps;
  return fps && fps > 0 ? 1 / fps : 0.02;
}

function assertUsableProbedDuration(
  probedSeconds: number,
  expectedSeconds: number,
  stagingPath: string,
): void {
  // A probe returning 0 or NaN cannot be compared against an expected
  // duration — it has to fail loud. Silently passing would regress the
  // truncate-then-succeed failure mode #3395 reported.
  if (!Number.isFinite(probedSeconds) || probedSeconds <= 0) {
    throw new Error(
      `Render artifact duration probe returned no usable duration for ${stagingPath} ` +
        `(got ${String(probedSeconds)}); expected ${expectedSeconds.toFixed(3)}s. ` +
        `Refusing to publish an artifact whose duration cannot be verified.`,
    );
  }
}

function assertDurationWithinTolerance(
  expectedSeconds: number,
  probedSeconds: number,
  toleranceSeconds: number,
  stagingPath: string,
): void {
  const deficit = expectedSeconds - probedSeconds;
  if (deficit <= toleranceSeconds) return;
  throw new Error(
    `Render artifact is truncated: expected ${expectedSeconds.toFixed(3)}s, ` +
      `probed ${probedSeconds.toFixed(3)}s ` +
      `(deficit ${deficit.toFixed(3)}s exceeds tolerance ${toleranceSeconds.toFixed(3)}s). ` +
      `Artifact: ${stagingPath}`,
  );
}

function hasUsableFrameCount(frames: number | undefined): frames is number {
  return frames !== undefined && Number.isFinite(frames) && frames > 0;
}

function assertFrameCountWithinTolerance(
  expectedFrames: number,
  probedFrames: number | undefined,
  stagingPath: string,
  toleranceFrames = 1,
): void {
  if (!hasUsableFrameCount(probedFrames)) {
    return;
  }
  const shortfall = expectedFrames - probedFrames;
  if (shortfall <= toleranceFrames) return;
  throw new Error(
    `Render artifact is truncated: expected ${expectedFrames} frames, ` +
      `probed ${probedFrames} frames ` +
      `(shortfall ${shortfall} frames). Artifact: ${stagingPath}`,
  );
}

function assertSizeMatches(
  expected: ArtifactValidationExpectation,
  probed: ArtifactDurationProbeResult,
  stagingPath: string,
): void {
  const { expectedWidth: width, expectedHeight: height } = expected;
  if (width === undefined || height === undefined) return;
  if (probed.width === undefined || probed.height === undefined) return;
  // A 4:2:0 encode pads an odd side up by one pixel.
  const fits = (want: number, got: number): boolean => got === want || got === want + (want % 2);
  if (fits(width, probed.width) && fits(height, probed.height)) return;
  throw new Error(
    `Render artifact has the wrong size: expected ${width}x${height}, ` +
      `probed ${probed.width}x${probed.height}. Artifact: ${stagingPath}`,
  );
}

/**
 * Stages a render beside its final destination and promotes only a validated
 * artifact. File promotion uses one atomic replacement rename, so an existing
 * file remains addressable until the new file replaces it. Replacing a
 * non-empty directory cannot be expressed as one portable rename; that case
 * uses a recoverable backup handoff while preserving the previous contents on
 * ordinary failures.
 *
 * When the caller passes an `expected` expectation to `validate()`, the
 * transaction additionally probes the staged artifact's container duration
 * (and decoded frame count when available) and rejects any artifact that is
 * significantly shorter than what the pipeline asked for. A directory artifact
 * is probed only when `expected.probeTarget` names a file inside it.
 * Without a directory probe target, the expectation instead checks exported
 * PNG frame files. The readable-non-empty check is a separate gate.
 */
export class ArtifactTransaction {
  private destination: string;
  outputIndex?: number;

  get destinationPath(): string {
    return this.destination;
  }
  readonly stagingPath: string;
  private readonly transactionDirectory: string;
  private readonly backupPath: string;
  private state: "active" | "committed" | "rolled-back" = "active";
  private readonly durationProbe: ArtifactDurationProbe;

  constructor(
    destinationPath: string,
    private readonly kind: ArtifactKind,
    private readonly fileSystem: ArtifactTransactionFileSystem = defaultFileSystem,
    durationProbe: ArtifactDurationProbe = defaultArtifactDurationProbe,
    private readonly logger: Pick<ProducerLogger, "debug"> = defaultLogger,
    private readonly inputs: () => readonly string[] = () => [],
    private readonly reads?: RenderInputs,
    private readonly reservedOutputIndexes: ReadonlySet<number> = new Set(),
  ) {
    this.destination = resolve(destinationPath);
    checkRenderOutput(this.destinationPath, kind, this.inputs());
    this.transactionDirectory = createSiblingTransactionDirectory(this.destinationPath);
    this.stagingPath = join(
      this.transactionDirectory,
      kind === "file" ? basename(this.destinationPath) : "output",
    );
    this.backupPath = join(this.transactionDirectory, TRANSACTION_BACKUP);
    this.durationProbe = durationProbe;
  }

  /** Throws for an artifact that must not be published. A video one frame short passes: resolves to the lost frame. */
  async validate(
    expected?: ArtifactValidationExpectation,
    options?: { signal?: AbortSignal },
  ): Promise<MissingFrame | undefined> {
    if (this.kind === "file") {
      assertReadableNonEmptyFile(this.stagingPath);
      if (!expected) return undefined;
      return this.assertArtifactDuration(expected, this.stagingPath, options?.signal);
    }
    const files = this.assertReadableNonEmptyDirectory();
    if (expected) await this.assertDirectoryExpectation(expected, files, options?.signal);
    return undefined;
  }

  private assertReadableNonEmptyDirectory(): string[] {
    let files: string[];
    try {
      files = collectDirectoryFiles(this.stagingPath);
    } catch (error) {
      throw new Error(`Render artifact is not a readable directory: ${this.stagingPath}`, {
        cause: error,
      });
    }
    if (files.length === 0) {
      throw new Error(`Render artifact directory is empty: ${this.stagingPath}`);
    }
    for (const file of files) assertReadableNonEmptyFile(file);
    return files;
  }

  /**
   * The named-entry and duration gates a directory artifact opts into. A
   * directory with a probe target checks duration; one without a probe target
   * checks the exported PNG frame count when the caller supplied it.
   */
  private async assertDirectoryExpectation(
    expected: ArtifactValidationExpectation,
    files: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> {
    for (const required of expected.requiredFiles ?? []) {
      const path = join(this.stagingPath, required);
      if (!existsSync(toWin32LongPath(path))) {
        throw new Error(`Render artifact directory is missing ${required}: ${this.stagingPath}`);
      }
      assertReadableNonEmptyFile(path);
    }
    if (expected.probeTarget !== undefined) {
      await this.assertArtifactDuration(
        expected,
        join(this.stagingPath, expected.probeTarget),
        signal,
      );
      return;
    }
    if (expected.expectedFrames === undefined) return;
    // Audio sidecars and unrelated nested files are not captured frames.
    const frameCount = files.filter(
      (file) => dirname(file) === this.stagingPath && /^frame_\d+\.png$/.test(basename(file)),
    ).length;
    if (frameCount === 0) {
      throw new Error(
        `Render artifact is truncated: expected ${expected.expectedFrames} frames, ` +
          `probed 0 frames. Artifact: ${this.stagingPath}`,
      );
    }
    // PNG counting tolerance stays separate from the one-frame video gate:
    // https://github.com/heygen-com/hyperframes/pull/3574
    assertFrameCountWithinTolerance(
      expected.expectedFrames,
      frameCount,
      this.stagingPath,
      Math.max(1, Math.ceil(expected.expectedFrames * 0.002)),
    );
  }

  private async assertArtifactDuration(
    expected: ArtifactValidationExpectation,
    probePath: string = this.stagingPath,
    signal?: AbortSignal,
  ): Promise<MissingFrame | undefined> {
    const expectedSeconds = expected.expectedDurationSeconds;
    if (!Number.isFinite(expectedSeconds) || expectedSeconds <= 0) return undefined;

    const probed = await this.runDurationProbe(probePath, signal);
    assertUsableProbedDuration(probed.durationSeconds, expectedSeconds, probePath);

    const toleranceSeconds = durationToleranceSeconds(expected);
    assertDurationWithinTolerance(
      expectedSeconds,
      probed.durationSeconds,
      toleranceSeconds,
      probePath,
    );

    if (expected.expectedFrames !== undefined) {
      if (!hasUsableFrameCount(probed.frames)) {
        try {
          this.logger.debug(
            "[Render] Frame-count validation skipped: no usable frame count was reported.",
            {
              event: "artifact_frame_count_unavailable",
              artifact: this.destinationPath,
              expectedFrames: expected.expectedFrames,
            },
          );
        } catch {
          // A diagnostic sink failure must not change the validation result.
        }
      }
      assertFrameCountWithinTolerance(expected.expectedFrames, probed.frames, probePath);
    }
    assertSizeMatches(expected, probed, probePath);
    const { expectedFrames, fps } = expected;
    if (!expectedFrames || !fps || probed.frames !== expectedFrames - 1) return undefined;
    return findMissingFrame(probePath, expectedFrames, fps, signal);
  }

  private async runDurationProbe(
    probePath: string,
    signal?: AbortSignal,
  ): Promise<ArtifactDurationProbeResult> {
    try {
      return await (signal ? this.durationProbe(probePath, signal) : this.durationProbe(probePath));
    } catch (error) {
      // Probe failure means we cannot assert; do not silently pass a gate the
      // caller asked for. Surfacing the probe error keeps the truncate-then-
      // succeed failure mode from regressing back into "validation passes".
      throw new Error(
        `Render artifact duration probe failed for ${probePath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      );
    }
  }

  async commit(signal?: AbortSignal): Promise<void> {
    if (this.state !== "active") {
      throw new Error(`Cannot commit an artifact transaction in state ${this.state}`);
    }
    await this.validate();
    if (this.kind !== "file") recordExport(this.stagingPath, this.kind);
    const inputs = this.inputs();
    if (this.reads?.includesDestination(this.destinationPath)) {
      await this.publishBeside(signal);
      return;
    }
    checkRenderOutput(this.destinationPath, this.kind, inputs);
    const hadDestination = this.fileSystem.existsSync(this.destinationPath);

    // Both files and new directories publish with one rename. In particular,
    // do not move an existing file out of the way first: rename replaces it
    // atomically, so readers see either the complete old file or the complete
    // new file and a failed rename leaves the old file untouched.
    if (this.kind === "file" || !hadDestination) {
      await this.publishByRename(hadDestination, signal);
      return;
    }

    signal?.throwIfAborted();
    this.replaceDirectory(this.kind);
  }

  private async publishByRename(hadDestination: boolean, signal?: AbortSignal): Promise<void> {
    try {
      this.fileSystem.renameSync(this.stagingPath, this.destinationPath);
    } catch (error) {
      if (this.kind !== "file" || hadDestination || !isWindowsHold(error)) throw error;
      await this.publishAnotherWay(error, signal);
    }
    this.state = "committed";
    this.cleanupTransactionDirectory();
  }

  private async publishIfFree(next: string, signal?: AbortSignal): Promise<boolean> {
    try {
      if (this.kind === "file") {
        const publish = this.fileSystem.publishRefusedRename ?? publishRefusedRename;
        await publish(this.stagingPath, next, { signal });
      } else {
        this.fileSystem.renameSync(this.stagingPath, next);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ENOTEMPTY") return false;
      throw error;
    }
    return true;
  }

  private async publishBeside(signal?: AbortSignal): Promise<string> {
    for (let index = 2; ; index++) {
      signal?.throwIfAborted();
      if (this.reservedOutputIndexes.has(index)) continue;
      const next = numberedOutput(this.destination, this.kind, index);
      if (lstatSync(next, { throwIfNoEntry: false })) continue;
      if (!(await this.publishIfFree(next, signal))) continue;
      this.destination = next;
      this.outputIndex = index;
      this.state = "committed";
      this.cleanupTransactionDirectory();
      return next;
    }
  }

  // Publishing over a non-empty directory still needs two renames. Recover the old
  // folder on a failed swap, and keep the backup if moving files back fails.
  private replaceDirectory(format: DirectoryFormat): void {
    this.fileSystem.renameSync(this.destinationPath, this.backupPath);
    try {
      checkRenderOutput(this.backupPath, format, []);
      this.fileSystem.renameSync(this.stagingPath, this.destinationPath);
      this.state = "committed";
    } catch (error) {
      // A competing transaction may have published while this destination was
      // temporarily vacant. Never remove that caller-visible directory: only
      // restore our backup while the destination remains unclaimed.
      this.restoreBackupIfDestinationUnclaimed();
      this.state = "rolled-back";
      if (!this.fileSystem.existsSync(this.backupPath)) this.cleanupTransactionDirectory();
      throw error;
    }
    removePreviousExport(this.backupPath, format);
    this.cleanupTransactionDirectory();
  }

  /** Rejects with the cancel, a full disk, or else the rename's own error. */
  private async publishAnotherWay(refused: unknown, signal?: AbortSignal): Promise<void> {
    const publish = this.fileSystem.publishRefusedRename ?? publishRefusedRename;
    try {
      await publish(this.stagingPath, this.destinationPath, { signal });
    } catch (error) {
      const diskFull = (error as NodeJS.ErrnoException).code === "ENOSPC";
      throw signal?.aborted || diskFull ? error : refused;
    }
  }

  rollback(): void {
    if (this.state !== "active") return;
    if (
      this.fileSystem.existsSync(this.backupPath) &&
      !this.fileSystem.existsSync(this.destinationPath)
    ) {
      this.fileSystem.renameSync(this.backupPath, this.destinationPath);
    }
    // The drawn film goes with the directory, not before: it is the proof that a film left outside is its half.
    if (!this.fileSystem.existsSync(this.backupPath)) this.cleanupTransactionDirectory();
    this.state = "rolled-back";
  }

  private restoreBackupIfDestinationUnclaimed(): void {
    if (
      !this.fileSystem.existsSync(this.backupPath) ||
      this.fileSystem.existsSync(this.destinationPath)
    ) {
      return;
    }
    try {
      this.fileSystem.renameSync(this.backupPath, this.destinationPath);
    } catch (error) {
      // Losing the rename race to a concurrent publisher is successful
      // recovery: its complete artifact owns the destination. Propagate other
      // restore failures so the caller can retry rollback with the backup kept.
      if (!this.fileSystem.existsSync(this.destinationPath)) throw error;
    }
  }

  private cleanupTransactionDirectory(): void {
    try {
      removeTransactionDirectory(this.transactionDirectory, (path) =>
        this.fileSystem.rmSync(path, { recursive: true, force: true }),
      );
    } catch {
      // Never turn a successfully published artifact into a failed render just
      // because best-effort cleanup of its private transaction directory failed.
    }
  }
}

export async function commitArtifactTransaction(
  transaction: ArtifactTransaction,
  assertNotAborted: () => void,
  signal?: AbortSignal,
): Promise<void> {
  assertNotAborted();
  await transaction.commit(signal);
}
