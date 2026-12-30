import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { join } from "node:path";
import { assertLiteralMediaOutput } from "@hyperframes/parsers/literal-media-input";
import { assertSeparateOutput, publishMediaFile } from "./media.js";

// A staged encode can succeed even when the final rename would replace the input.
export function assertCopyOutput(input: string, out: string, flag: "--out" | "--normalize") {
  assertLiteralMediaOutput(out);
  assertSeparateOutput(out, [input], flag);
}

// Plan the whole set before writing its first file. Check again after each encode.
export function measureOutput(input: string, dir: string, name: string) {
  const path = join(dir, name);
  assertCopyOutput(input, path, "--out");
  return {
    path,
    publish: (staged: string) => publishMediaFile(staged, path, [input]),
    write(data: string | Uint8Array) {
      replaceFileAtomically(path, data, undefined, undefined, {
        beforeRename() {
          assertSeparateOutput(path, [input]);
        },
      });
      return path;
    },
  };
}
