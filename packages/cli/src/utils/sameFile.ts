import { statSync } from "node:fs";
import { fileId } from "@hyperframes/core/file-id";
export { sameFile } from "@hyperframes/core/file-id";

function inputId(path: string) {
  const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stats && fileId(stats);
}

export class InputFiles {
  readonly paths = new Set<string>();
  private readonly ids = new Set<string>();

  remember(paths: readonly string[]) {
    for (const path of paths) {
      this.paths.add(path);
      const id = inputId(path);
      if (id) this.ids.add(id);
    }
  }

  matches(path: string): boolean {
    const id = inputId(path);
    return !!id && this.ids.has(id);
  }
}
