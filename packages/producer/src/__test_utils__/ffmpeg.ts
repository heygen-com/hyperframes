import { spawnSync } from "node:child_process";
import { getFfmpegBinary, getFfprobeBinary } from "@hyperframes/engine";

const runs = (binary: string) => spawnSync(binary, ["-version"]).status === 0;

export const FFMPEG = getFfmpegBinary();
export const FFPROBE = getFfprobeBinary();
export const HAS_FFMPEG = runs(FFMPEG) && runs(FFPROBE);
/**
 * For `skipIf`: a machine without FFmpeg skips, but CI runs the test so a missing FFmpeg fails there.
 * Any non-empty `CI`, even `false`, counts as CI: the loud side.
 */
export const skipsWithoutFfmpeg = (hasFfmpeg: boolean, ci: string | undefined): boolean =>
  !hasFfmpeg && !ci;
export const NO_FFMPEG = skipsWithoutFfmpeg(HAS_FFMPEG, process.env.CI);
