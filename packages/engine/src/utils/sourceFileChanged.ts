// fallow-ignore-file unused-class-member
export class SourceFileChangedError extends Error {
  readonly code = "SOURCE_FILE_CHANGED";
  readonly retryable = false;

  constructor(readonly projectPaths: readonly string[]) {
    super(`source file changed during the render: ${projectPaths.join(", ")}`);
    this.name = "SourceFileChangedError";
  }
}
