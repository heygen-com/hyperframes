import { terminalText } from "@hyperframes/core/terminal-text";
import { c } from "../ui/colors.js";
import { addOwnProject, isOwnProject, ownProjectsFile } from "./ownProjects.js";
import { outsideAssetsAllowed } from "./receivedRender.js";

/** `--include-outside-files` also lists the project as the person's own, so later renders take its outside files. */
export function outsideAssetsAllowedOrWarn(
  projectDir: string,
  entryFile: string | undefined,
  includeOutsideFiles = false,
): boolean {
  if (includeOutsideFiles && !isOwnProject(projectDir) && !addOwnProject(projectDir))
    console.warn(
      c.warn(
        `  Could not add this project to your own projects for next time: ${terminalText(ownProjectsFile())} could not be read or written.`,
      ),
    );
  return outsideAssetsAllowed(
    projectDir,
    entryFile,
    (line) => console.warn(c.warn(`  ${terminalText(line)}`)),
    {
      ownProjectsOnly: !includeOutsideFiles,
    },
  );
}
