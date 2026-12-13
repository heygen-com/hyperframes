import { cpuBudget } from "./systemMemory.js";

export const X265_MAX_THREADS = 16;

export type SoftwareVideoEncoder = "libx264" | "libx265" | "libvpx-vp9" | "prores_ks";

function resolveThreadCount(parallelism: number, cap = Infinity): string {
  return String(Math.min(cap, Math.max(1, Math.floor(parallelism))));
}

/** Pin software encoder threads to the CPU quota, never ffmpeg's host-core guess. */
export function appendSoftwareEncoderThreadsArg(
  args: string[],
  encoder: SoftwareVideoEncoder,
  parallelism: number = cpuBudget(),
): void {
  const cap = encoder === "libx265" ? X265_MAX_THREADS : Infinity;
  args.push("-threads", resolveThreadCount(parallelism, cap));
}

export function appendInputDecodeThreadsArg(
  args: string[],
  parallelism: number = cpuBudget(),
): void {
  args.push("-threads", resolveThreadCount(parallelism));
}

export function appendFilterThreadsArg(args: string[], parallelism: number = cpuBudget()): void {
  args.push("-filter_threads", resolveThreadCount(parallelism));
}
