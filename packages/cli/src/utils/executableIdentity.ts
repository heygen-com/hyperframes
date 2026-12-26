import { statSync } from "node:fs";

export function executableIdentity(path: string | undefined): string | undefined {
  const stat = path ? statSync(path, { throwIfNoEntry: false }) : undefined;
  return stat && [path, stat.dev, stat.ino, stat.size, stat.mtimeMs].join("\0");
}
