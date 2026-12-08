export function beginFrameRunsOn(platform: NodeJS.Platform, windowsBeginFrame: boolean): boolean {
  return platform === "linux" || (platform === "win32" && windowsBeginFrame);
}
