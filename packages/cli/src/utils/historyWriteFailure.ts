import { accessSync, constants } from "node:fs";

const WRITE_CALLS: readonly string[] = [
  "mkdir",
  "write",
  "rename",
  "unlink",
  "link",
  "copyfile",
  "rmdir",
  "symlink",
  "utime",
  "ftruncate",
  "fsync",
];

function readableOrMissing(path: string): boolean {
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export function historyWriteFailure(error: unknown): "denied" | "full" | undefined {
  const { code, syscall = "", path } = error as NodeJS.ErrnoException;
  const full = code === "ENOSPC" || code === "EDQUOT";
  if (!full && code !== "EACCES" && code !== "EPERM" && code !== "EROFS") return;
  if (syscall === "open" || syscall === "access") {
    if (!path || !readableOrMissing(path)) return;
  } else if (!WRITE_CALLS.includes(syscall)) return;
  return full ? "full" : "denied";
}
