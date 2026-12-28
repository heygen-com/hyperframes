import { parseProjectIdFromHash } from "./projectRouting";

export function hasProjectPicker(): boolean {
  return (
    globalThis.document
      ?.querySelector?.('meta[name="hyperframes-projects"]')
      ?.getAttribute("content") === "1"
  );
}

export function projectScopedUrl(path: string): string {
  if (!hasProjectPicker() || !path.startsWith("/api/") || path.startsWith("/api/projects"))
    return path;
  const id = parseProjectIdFromHash(location.hash);
  if (!id) return path;
  return path + (path.includes("?") ? "&" : "?") + "project=" + encodeURIComponent(id);
}
