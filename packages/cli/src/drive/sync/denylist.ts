const IGNORED_NAMES = new Set([
  ".git",
  "node_modules",
  ".hyperframes",
  ".ds_store",
  "thumbs.db",
  "desktop.ini",
  ".spotlight-v100",
  ".trashes",
  ".fseventsd",
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
  "yarn.lock",
  "pnpm-lock.yaml",
]);

const CONFLICT_COPY = / \(conflict \d{4}-\d{2}-\d{2} \d{6}\)(\.[^.]*)?$/;

export function isIgnoredName(name: string): boolean {
  const key = name.toLowerCase();
  if (IGNORED_NAMES.has(key)) return true;
  if (key === ".env" || key.startsWith(".env.")) return true;
  if (key.startsWith("._")) return true;
  return CONFLICT_COPY.test(name);
}

export function isIgnoredPath(rel: string): boolean {
  return rel.split("/").some(isIgnoredName);
}

export function isSafeRelativePath(rel: string): boolean {
  if (!rel || rel.startsWith("/") || rel.includes("\0") || rel.includes("\\")) return false;
  return rel.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}
