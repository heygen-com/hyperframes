// fallow-ignore-file unused-class-member
import { withOwnerPaths } from "../services/ownerFiles.js";
import { shownFile } from "./withoutFileNames.js";

/** What a render reads a linked clip's sound from is named by the clip, with this after it. */
const SOUND_OF_CLIP = / \(audio file\)$/;

/** An error about linked source files. It names them as a message may; `ownerFilesOf` has their paths. */
export class SourceFilesError extends Error {
  readonly projectPaths: readonly string[];

  constructor(said: string, projectPaths: readonly string[]) {
    const shown = projectPaths.map(shownFile);
    super(`${said}: ${shown.join(", ")}`);
    this.projectPaths = shown;
    withOwnerPaths(
      this,
      projectPaths.map((path) => path.replace(SOUND_OF_CLIP, "")),
    );
  }
}

export class SourceFileChangedError extends SourceFilesError {
  readonly code = "SOURCE_FILE_CHANGED";
  readonly retryable = false;

  constructor(projectPaths: readonly string[]) {
    super("source file changed during the render", projectPaths);
    this.name = "SourceFileChangedError";
  }
}
