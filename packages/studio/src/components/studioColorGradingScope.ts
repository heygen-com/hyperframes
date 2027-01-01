import { saveProjectFilesWithHistory } from "../utils/studioFileHistory";
import {
  keepKnownColorGradingValues,
  patchMediaColorGradingInHtml,
} from "./editor/colorGradingScopePatch";
import { hasRelativeLutSource } from "./studioMediaJobs";
import { openTrackedStudioEdit } from "../utils/studioPendingEdits";
import type { RecordEditInput } from "../utils/studioFileHistory";
import type { StudioEditIds } from "../utils/studioPendingEdits";

export type ColorGradingScope = "source-file" | "project";
export type ColorGradingScopeResult = { changedFiles: number; changedElements: number };

type ProjectFileReader = (path: string) => Promise<string>;
type ProjectFileWriter = (path: string, content: string) => Promise<void>;
type ShowToast = (message: string, tone?: "error" | "info") => void;
type RecordEdit = (entry: RecordEditInput) => Promise<void>;

export const EMPTY_COLOR_GRADING_SCOPE_RESULT: ColorGradingScopeResult = {
  changedFiles: 0,
  changedElements: 0,
};

interface ApplyColorGradingScopeOptions {
  scope: ColorGradingScope;
  value: string | null;
  selectedSourceFile: string;
  compositionPaths: string[];
  projectId: string;
  waitForPendingDomEditSaves: () => Promise<void>;
  readProjectFile: ProjectFileReader;
  writeProjectFile: ProjectFileWriter;
  recordEdit: RecordEdit;
  reloadPreview: () => void;
  showToast: ShowToast;
}

function colorGradingScopePaths(
  scope: ColorGradingScope,
  selectedSourceFile: string,
  compositionPaths: string[],
): string[] {
  return scope === "source-file" ? [selectedSourceFile] : compositionPaths;
}

export function applyColorGradingScopeUpdate(
  options: ApplyColorGradingScopeOptions,
): Promise<ColorGradingScopeResult> {
  return openTrackedStudioEdit((editIds) => applyInEdit(options, editIds));
}

// fallow-ignore-next-line complexity
async function applyInEdit(
  {
    scope,
    value,
    selectedSourceFile,
    compositionPaths,
    projectId,
    waitForPendingDomEditSaves,
    readProjectFile,
    writeProjectFile,
    recordEdit,
    reloadPreview,
    showToast,
  }: ApplyColorGradingScopeOptions,
  editIds: StudioEditIds,
): Promise<ColorGradingScopeResult> {
  await waitForPendingDomEditSaves();
  const copied = value ? keepKnownColorGradingValues(value) : null;
  if (value && copied === null) {
    showToast("That color grading could not be read, so nothing was applied.", "error");
    return EMPTY_COLOR_GRADING_SCOPE_RESULT;
  }
  if (scope === "project" && hasRelativeLutSource(copied)) {
    showToast(
      "Project-wide color grading cannot copy relative LUT paths. Apply to this file or use a URL/data LUT.",
      "error",
    );
    return EMPTY_COLOR_GRADING_SCOPE_RESULT;
  }

  let changedElements = 0;
  const patchGrading = (before: string) => {
    const result = patchMediaColorGradingInHtml(before, copied);
    changedElements += result.count;
    return result.html;
  };
  const paths = colorGradingScopePaths(scope, selectedSourceFile, compositionPaths);
  const changedPaths = await saveProjectFilesWithHistory({
    projectId,
    label: copied ? "Apply color grading" : "Clear color grading",
    files: Object.fromEntries(paths.map((path) => [path, patchGrading])),
    readFile: readProjectFile,
    writeFile: writeProjectFile,
    recordEdit,
    editIds,
  });
  if (changedPaths.length === 0) {
    showToast("No color grading changed", "info");
    return EMPTY_COLOR_GRADING_SCOPE_RESULT;
  }
  reloadPreview();
  showToast(
    `${copied ? "Applied" : "Cleared"} color grading on ${changedElements} media item${changedElements === 1 ? "" : "s"}`,
    "info",
  );
  return { changedFiles: changedPaths.length, changedElements };
}
