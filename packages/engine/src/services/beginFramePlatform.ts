/** Whether BeginFrame capture may be requested here: Linux, or Windows with `windowsBeginFrame` on. */
export function beginFrameRunsOn(platform: NodeJS.Platform, windowsBeginFrame: boolean): boolean {
  return platform === "linux" || (platform === "win32" && windowsBeginFrame);
}
