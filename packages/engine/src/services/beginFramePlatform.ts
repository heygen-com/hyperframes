/** Whether BeginFrame capture may be requested here: Linux, or Windows with `PRODUCER_WINDOWS_BEGINFRAME=true`. */
export function beginFrameRunsOn(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    platform === "linux" || (platform === "win32" && env.PRODUCER_WINDOWS_BEGINFRAME === "true")
  );
}
