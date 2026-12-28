import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isProjectIgnoredDir } from "@hyperframes/core/project-folders";
import type { ResolvedProject } from "@hyperframes/studio-server";

export function previewProject(root: string, id: string): ResolvedProject | null {
  if (
    !id ||
    id === "." ||
    id === ".." ||
    /[\\/:]/.test(id) ||
    isProjectIgnoredDir(id) ||
    Array.from(id).some((char) => char.charCodeAt(0) < 32)
  )
    return null;
  const dir = join(root, id);
  try {
    if (lstatSync(dir).isDirectory() && lstatSync(join(dir, "index.html")).isFile())
      return { id, dir, title: id };
  } catch {
    return null;
  }
  return null;
}

export function previewProjects(root: string): ResolvedProject[] {
  return readdirSync(root, { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? (previewProject(root, entry.name) ?? []) : []))
    .sort((a, b) => a.id.localeCompare(b.id));
}
