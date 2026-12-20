import type { HistoryTarget } from "@hyperframes/studio-server";
import { buildProjectApiPath } from "./projectRouting";
import type { MutableRefObject } from "react";
import { serializeStudioFileMutations } from "./studioFileMutationCoordinator";
import { createStudioSaveHttpError, type StudioToastFailure } from "./studioSaveDiagnostics";
import { studioApiFetch } from "./studioApiFetch";
import type { PatchTarget } from "./sourcePatcher";
import { currentStudioEditIds } from "./studioPendingEdits";

export type EditContextTarget = HistoryTarget;

export function editContextTarget(
  file: string,
  target: PatchTarget & { label?: string },
): EditContextTarget {
  return {
    file,
    ...(target.id && { id: target.id }),
    ...(target.hfId && { hfId: target.hfId }),
    ...(target.selector && { selector: target.selector }),
    ...(target.selectorIndex !== undefined && { selectorIndex: target.selectorIndex }),
    ...(target.label && { name: target.label }),
  };
}

export interface RecordEditInput {
  targets?: EditContextTarget[];
  label: string;
  coalesceKey?: string;
  coalesceMs?: number;
  files: Record<string, { before: string; after: string }>;
  created?: string[];
  editIds?: string[];
}

export interface DomEditCommitBaseParams {
  activeCompPath: string | null;
  showToast: (message: string, tone?: "error" | "info", failure?: StudioToastFailure) => void;
  writeProjectFile: ProjectFileWriter;
  editHistory: { recordEdit: (entry: RecordEditInput) => Promise<void> };
  projectIdRef: MutableRefObject<string | null>;
  reloadPreview: () => void;
  clearDomSelection: () => void;
}

type ProjectFileWriter = (path: string, content: string, expectedContent?: string) => Promise<void>;

interface SaveProjectFilesWithHistoryInput {
  projectId: string;
  label: string;
  targets?: EditContextTarget[];
  coalesceKey?: string;
  coalesceMs?: number;
  files: Record<string, (contentInsideFileQueue: string) => string>;
  readFile: (path: string) => Promise<string>;
  writeFile: ProjectFileWriter;
  recordEdit: (entry: RecordEditInput) => Promise<void>;
  // What a path holds on disk when a server rewrite already moved it past the history's "before".
  diskContent?: Record<string, string>;
  editIds?: string[];
}

export async function readProjectFileContent(pid: string, path: string): Promise<string> {
  const response = await studioApiFetch(
    buildProjectApiPath(pid, `/files/${encodeURIComponent(path)}`),
  );
  if (!response.ok) {
    throw await createStudioSaveHttpError(response, `Failed to read ${path}`, { path });
  }
  const data = (await response.json()) as { content?: string };
  if (typeof data.content !== "string") {
    throw new Error(`Missing file contents for ${path}`);
  }
  return data.content;
}

export async function saveProjectFilesWithHistory(
  input: SaveProjectFilesWithHistoryInput,
): Promise<string[]> {
  const editIds = input.editIds ?? currentStudioEditIds();
  return serializeStudioFileMutations(input.writeFile, Object.keys(input.files), () =>
    writeProjectFilesWithHistoryInQueue({ ...input, editIds }),
  );
}

// `rewrite` returns what the server left on disk (and the edit's final content if it goes further), or null.
export async function saveServerRewriteWithHistory(input: {
  projectId: string;
  path: string;
  label: string;
  coalesceKey?: string;
  coalesceMs?: number;
  writeFile: ProjectFileWriter;
  recordEdit: (entry: RecordEditInput) => Promise<void>;
  rewrite: (original: string) => Promise<{ disk: string; after?: string } | null>;
  editIds?: string[];
}): Promise<boolean> {
  const { projectId, path, writeFile } = input;
  const editIds = input.editIds ?? currentStudioEditIds();
  return serializeStudioFileMutations(writeFile, [path], async () => {
    const original = await readProjectFileContent(projectId, path);
    const result = await input.rewrite(original);
    if (!result) return false;
    await writeProjectFilesWithHistoryInQueue({
      ...input,
      files: { [path]: () => result.after ?? result.disk },
      readFile: async () => original,
      diskContent: { [path]: result.disk },
      editIds,
    });
    return true;
  });
}

export async function writeProjectFilesWithHistoryInQueue({
  label,
  targets,
  coalesceKey,
  coalesceMs,
  files,
  readFile,
  writeFile,
  recordEdit,
  diskContent,
  editIds = currentStudioEditIds(),
}: SaveProjectFilesWithHistoryInput): Promise<string[]> {
  const snapshots: Record<string, { before: string; after: string }> = {};
  for (const [path, build] of Object.entries(files)) {
    const before = await readFile(path);
    const after = build(before);
    if (before !== after) {
      snapshots[path] = { before, after };
    }
  }

  const changedPaths = Object.keys(snapshots);
  if (changedPaths.length === 0) return [];

  const writtenPaths: string[] = [];
  try {
    for (const path of changedPaths) {
      await writeFile(path, snapshots[path].after, diskContent?.[path] ?? snapshots[path].before);
      writtenPaths.push(path);
    }

    await recordEdit({
      label,
      coalesceKey,
      coalesceMs,
      ...(targets?.length && { targets }),
      files: snapshots,
      editIds,
    });
  } catch (error) {
    try {
      for (const path of writtenPaths.reverse()) {
        await writeFile(path, snapshots[path].before, snapshots[path].after);
      }
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        "Failed to save project files and rollback did not complete",
      );
    }
    throw error;
  }
  return changedPaths;
}
