import { terminalText } from "@hyperframes/core/terminal-text";
import { c } from "../ui/colors.js";
import { errorBox } from "../ui/format.js";
import { failCommand } from "./commandResult.js";
import { addOwnProject, isOwnProject, ownProjectsFile } from "./ownProjects.js";
import { outsideAssetsAllowed } from "./receivedRender.js";

/** `--include-outside-files` also lists the project as the person's own, so later renders take its outside files. */
export function outsideAssetsAllowedOrWarn(
  projectDir: string,
  entryFile: string | undefined,
  includeOutsideFiles = false,
  collectLeftOut?: (line: string) => void,
): boolean {
  if (includeOutsideFiles && !isOwnProject(projectDir)) {
    const notAdded = !addOwnProject(projectDir)
      ? `${terminalText(ownProjectsFile())} could not be read or written.`
      : !isOwnProject(projectDir)
        ? "its file system does not tell one folder from another (no inode number or creation time), so pass --include-outside-files each time."
        : null;
    if (notAdded !== null)
      console.warn(
        c.warn(`  Could not add this project to your own projects for next time: ${notAdded}`),
      );
  }
  return outsideAssetsAllowed(
    projectDir,
    entryFile,
    (line) => {
      const text = terminalText(line);
      collectLeftOut?.(text);
      console.warn(c.warn(`  ${text}`));
    },
    {
      ownProjectsOnly: !includeOutsideFiles,
    },
  );
}

/** Shared --strict-media gate for local, batch, and Docker renders. */
export function failOnLeftOutMedia(
  leftOut: readonly string[],
  strictMedia: boolean | undefined,
): void {
  if (strictMedia !== true || leftOut.length === 0) return;
  errorBox(
    "Render left out referenced media",
    leftOut.join("\n"),
    "Run with --include-outside-files to bring those files into the render, or move them into the project.",
  );
  failCommand(1, undefined, "left_out_media");
}
