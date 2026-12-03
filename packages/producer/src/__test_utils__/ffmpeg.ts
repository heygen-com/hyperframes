import { spawnSync } from "node:child_process";
import { getFfmpegBinary, getFfprobeBinary } from "@hyperframes/engine";

const runs = (binary: string) => spawnSync(binary, ["-version"]).status === 0;

export const FFMPEG = getFfmpegBinary();
export const HAS_FFMPEG = runs(FFMPEG) && runs(getFfprobeBinary());
/** For `skipIf`: a machine without FFmpeg skips, but CI runs the test so a missing FFmpeg fails there. */
export const NO_FFMPEG = !HAS_FFMPEG && !process.env.CI;
