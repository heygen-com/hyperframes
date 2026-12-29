export function fileId(stat: import("node:fs").BigIntStats): string | null;
export function receivedFileState(
  projectDir: string,
  path: string,
  options?: { atOrAboveOnly?: boolean },
): "received" | "unchecked" | null;
export function isStudioPrivatePath(relPath: string): boolean;
