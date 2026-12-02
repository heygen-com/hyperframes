import { openComposition } from "@hyperframes/sdk";
import type { Composition } from "@hyperframes/sdk";
import { trackStudioEvent } from "../utils/studioTelemetry";
import { studioApiFetch } from "../utils/studioApiFetch";

export type ReadProjectFileFn = (
  projectId: string,
  path: string,
) => Promise<{ ok: true; content: string } | { ok: false; reason: string }>;

export interface ReadFailureState<TFailure extends { ok: false; reason: string }> {
  fileTree: readonly string[];
  fileTreeLoaded: boolean;
  refreshedAbsentPaths: Set<string>;
  reportFailure: (read: TFailure, projectId: string, pathInTree: boolean | null) => string | null;
  setUnreachableProject: (value: string | null) => void;
  setCompositionMissing: (value: boolean) => void;
  onAbsentRead?: (path: string) => void;
}

export function applyReadFailure<TFailure extends { ok: false; reason: string }>(
  state: ReadFailureState<TFailure>,
  read: TFailure,
  forProjectId: string,
  forPath: string,
): void {
  const pathInTree = state.fileTreeLoaded ? state.fileTree.includes(forPath) : null;
  state.setUnreachableProject(state.reportFailure(read, forProjectId, pathInTree));
  state.setCompositionMissing(read.reason === "absent");
  if (read.reason !== "absent") return;
  const key = `${forProjectId}:${forPath}`;
  if (state.refreshedAbsentPaths.has(key)) return;
  state.refreshedAbsentPaths.add(key);
  state.onAbsentRead?.(forPath);
}

export function reportSessionOpenError(error: unknown): void {
  trackStudioEvent("sdk_session_unavailable", {
    stage: "open",
    error_name: error instanceof Error ? error.name : typeof error,
    error: error instanceof Error ? error.message : String(error),
  });
}

async function readProjectHtmlFiles(
  projectId: string,
  activeCompPath: string,
  activeContent: string,
  readFile: ReadProjectFileFn,
): Promise<Map<string, string>> {
  const files = new Map<string, string>([[activeCompPath, activeContent]]);
  let listed: unknown;
  try {
    const res = await studioApiFetch(`/api/projects/${encodeURIComponent(projectId)}`);
    if (!res.ok) return files;
    const body = (await res.json()) as { files?: unknown };
    listed = body.files;
  } catch {
    return files;
  }
  if (!Array.isArray(listed)) return files;
  const htmlPaths = listed
    .map((entry) =>
      typeof entry === "string"
        ? entry
        : entry && typeof entry === "object" && "path" in entry && typeof entry.path === "string"
          ? entry.path
          : null,
    )
    .filter(
      (rel): rel is string => rel !== null && /\.html?$/i.test(rel) && rel !== activeCompPath,
    );
  await Promise.all(
    htmlPaths.map(async (rel) => {
      const sibling = await readFile(projectId, rel);
      if (sibling.ok) files.set(rel, sibling.content);
    }),
  );
  return files;
}

export async function openProjectComposition(
  projectId: string,
  activeCompPath: string,
  content: string,
  readFile: ReadProjectFileFn,
): Promise<Composition> {
  const projectFiles = await readProjectHtmlFiles(projectId, activeCompPath, content, readFile);
  return openComposition(content, {
    history: false,
    persistPath: activeCompPath,
    projectFiles,
  });
}
