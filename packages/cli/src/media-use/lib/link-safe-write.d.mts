export function ownFolder(base: string, rel: string): string;
export function writeTempBeside(path: string, content: string | Uint8Array): string;
export function replaceFile(path: string, content: string | Uint8Array): void;
export function replaceFileWith(path: string, write: (temp: string) => void): void;
export function renameRidingWindowsHolds(from: string, to: string): void;
export function removeRidingFileHolds(
  path: string,
  options?: import("node:fs").RmOptions,
  shouldRemove?: () => boolean,
): void;
export function sleepMs(ms: number): void;
