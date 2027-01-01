import { relative, resolve } from "node:path";
import {
  collectSubCompositionSrcs,
  readProjectFile,
  resolveCompositionSrc,
} from "@hyperframes/parsers/asset-resolution";
import { isPathInside } from "@hyperframes/core";

/** The entry file plus every sub-composition file it mounts, nested ones included, as project-relative paths. */
export function projectCompositionFiles(projectDir: string, entry = "index.html"): string[] {
  const files: string[] = [];
  const visit = (file: string): void => {
    if (files.includes(file)) return;
    const path = resolve(projectDir, file);
    if (!isPathInside(path, projectDir)) return;
    const source = readProjectFile(path);
    if (source.kind !== "file") return;
    files.push(file);
    for (const src of collectSubCompositionSrcs(source.text)) {
      const mounted = resolveCompositionSrc(projectDir, src);
      if (mounted) visit(relative(projectDir, mounted).split("\\").join("/"));
    }
  };
  visit(entry);
  return files;
}
