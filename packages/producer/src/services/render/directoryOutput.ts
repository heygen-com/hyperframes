import { rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { toWin32LongPath } from "@hyperframes/core/atomic-file";
import { checkRenderOutput } from "@hyperframes/core/projects";
import { quotedFilePath } from "@hyperframes/core/terminal-text";

export type DirectoryFormat = "hls" | "png-sequence";

export function removePreviousExport(backup: string, format: DirectoryFormat) {
  try {
    const names = checkRenderOutput(backup, format, []);
    for (const name of names) unlinkSync(toWin32LongPath(join(backup, name)));
    rmdirSync(toWin32LongPath(backup));
  } catch (cause) {
    throw new Error(`Export published. Remaining files are in ${quotedFilePath(backup)}.`, {
      cause,
    });
  }
}
