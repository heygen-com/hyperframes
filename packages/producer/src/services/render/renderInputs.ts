import { fstatSync, readdirSync, statSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fileId } from "@hyperframes/core/file-id";
import { assetReads } from "@hyperframes/parsers/asset-resolution";

export class RenderInputs {
  readonly ids = new Set<string | null>();

  run<T>(work: () => T): T {
    return assetReads.run(this, work);
  }

  // Server and compiler reads already have an open descriptor. FFmpeg takes a filename.
  readonly observe = (input: string | number) => {
    try {
      const file =
        typeof input === "number"
          ? fstatSync(input, { bigint: true })
          : statSync(/^file:/i.test(input) ? fileURLToPath(input) : input, { bigint: true });
      this.ids.add(fileId(file));
    } catch {
      this.ids.add(null);
    }
  };

  private used(path: string): boolean {
    const id = fileId(statSync(path, { bigint: true }));
    return id === null || this.ids.has(id);
  }

  includesDestination(path: string): boolean {
    try {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (!entry) return false;
      if (this.ids.has(null) || this.used(path)) return true;
      // Replaceable exports contain only regular files. The receipt check rejects subfolders.
      return entry.isDirectory() && readdirSync(path).some((name) => this.used(join(path, name)));
    } catch {
      return true;
    }
  }
}
