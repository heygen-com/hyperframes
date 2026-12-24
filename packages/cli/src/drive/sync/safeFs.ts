import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { UnsafePathError } from "./errors.js";
import { isSafeRelativePath } from "./denylist.js";

async function kind(path: string): Promise<"missing" | "dir" | "file" | "link"> {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) return "link";
    return stat.isDirectory() ? "dir" : "file";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
}

export async function prepareTarget(root: string, rel: string): Promise<string> {
  if (!isSafeRelativePath(rel)) throw new UnsafePathError(rel);
  const parts = rel.split("/");
  let at = root;
  for (const part of parts.slice(0, -1)) {
    at = join(at, part);
    const found = await kind(at);
    if (found === "missing") await mkdir(at);
    else if (found !== "dir") throw new UnsafePathError(rel);
  }
  const target = join(at, parts[parts.length - 1] as string);
  if ((await kind(target)) === "link") throw new UnsafePathError(rel);
  return target;
}
