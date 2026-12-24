import { readdir, realpath } from "node:fs/promises";
import { readMarks, type FolderMark } from "./sync/mark.js";
import { FolderError } from "./sync/errors.js";
import type { DriveBinding } from "./sync/types.js";
import type { BindingStore } from "./sync/binding.js";

const OTHER_PROJECT = "This folder is linked to a different project.";

export interface FolderState {
  realDir: string;
  mark: FolderMark | null;
  ownMark: boolean;
  binding: DriveBinding | null;
}

export async function inspectFolder(dir: string, store: BindingStore): Promise<FolderState> {
  const realDir = await realpath(dir);
  const marks = await readMarks(realDir);
  if (marks.kind === "mixed") throw new FolderError(OTHER_PROJECT, "folder_other_project");
  return {
    realDir,
    mark: marks.kind === "found" ? marks.mark : null,
    ownMark: marks.kind === "found" && marks.own,
    binding: await store.get(realDir),
  };
}

export function assertProject(state: FolderState, projectId: string): void {
  const marked = state.mark && state.mark.project_id !== projectId;
  const bound = state.binding && state.binding.project_id !== projectId;
  if (marked || bound) throw new FolderError(OTHER_PROJECT, "folder_other_project");
}

export async function assertEmptyOrLinked(state: FolderState): Promise<void> {
  if (state.mark || state.binding) return;
  if ((await readdir(state.realDir)).length > 0) {
    throw new FolderError(
      "This folder isn't empty and isn't linked to this project. Choose a new or empty folder.",
      "folder_not_empty",
    );
  }
}
