export const DEFAULT_VP9_CPU_USED = 4;
export const MIN_VP9_CPU_USED = -8;
export const MAX_VP9_CPU_USED = 8;

export function normalizeVp9CpuUsed(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_VP9_CPU_USED;
  const integer = Math.trunc(value);
  return Math.max(MIN_VP9_CPU_USED, Math.min(MAX_VP9_CPU_USED, integer));
}

export function appendVp9CpuUsedArg(args: string[], value: number | undefined): void {
  args.push("-cpu-used", String(normalizeVp9CpuUsed(value)));
}

/**
 * libvpx-vp9 `-deadline` choice. `auto` derives it from the quality preset
 * (`realtime` for draft, `good` otherwise); `good` and `realtime` pin it.
 *
 * Under `good`, libvpx clamps `-cpu-used` to 5, so `vp9CpuUsed` values of 6–8
 * only take effect with `realtime`.
 */
export type Vp9DeadlineSetting = "auto" | "good" | "realtime";

export const DEFAULT_VP9_DEADLINE: Vp9DeadlineSetting = "auto";

export function isVp9DeadlineSetting(value: unknown): value is Vp9DeadlineSetting {
  return value === "auto" || value === "good" || value === "realtime";
}

export function vp9Deadline(
  preset: string,
  setting: Vp9DeadlineSetting | undefined = DEFAULT_VP9_DEADLINE,
): "realtime" | "good" {
  if (setting === "good" || setting === "realtime") return setting;
  return preset === "realtime" || preset === "ultrafast" ? "realtime" : "good";
}
