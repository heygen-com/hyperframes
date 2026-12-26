// fallow-ignore-file unused-class-member
import { withOwnerPaths } from "../services/ownerFiles.js";
import { shownFile } from "./withoutFileNames.js";

/** An error about linked source files. It names them as a message may; `ownerFilesOf` has their paths. */
export class SourceFilesError extends Error {
  readonly projectPaths: readonly string[];

  constructor(said: string, projectPaths: readonly string[], ownerPaths = projectPaths) {
    const shown = projectPaths.map(shownFile);
    super(`${said}: ${shown.join(", ")}`);
    this.projectPaths = shown;
    withOwnerPaths(this, ownerPaths);
  }
}

export class SourceFileChangedError extends SourceFilesError {
  readonly code = "SOURCE_FILE_CHANGED";
  readonly retryable = false;

  constructor(projectPaths: readonly string[], ownerPaths = projectPaths) {
    super("source file changed during the render", projectPaths, ownerPaths);
    this.name = "SourceFileChangedError";
  }
}
