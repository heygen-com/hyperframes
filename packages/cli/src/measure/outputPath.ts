import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { join } from "node:path";
import { assertLiteralMediaOutput } from "@hyperframes/parsers/literal-media-input";
import { assertSeparateOutput, mediaOutputCheck, publishMediaFile } from "./media.js";

// A staged encode can succeed even when the final rename would replace the input.
export function assertCopyOutput(input: string, out: string, flag: "--out" | "--normalize") {
  assertLiteralMediaOutput(out);
  assertSeparateOutput(out, [input], flag);
}

// Plan the whole set before writing its first file. Check again after each encode.
export function measureOutputs(input: string) {
  const check = mediaOutputCheck([input]);
  return (dir: string, name: string) => measureOutput(check, dir, name);
}

export type MeasureOutput = ReturnType<typeof measureOutput>;

function measureOutput(check: (path: string) => void, dir: string, name: string) {
  const path = join(dir, name);
  assertLiteralMediaOutput(path);
  check(path);
  return {
    path,
    publish: (staged: string) => publishMediaFile(staged, path, check),
    write(data: string | Uint8Array) {
      replaceFileAtomically(path, data, undefined, undefined, {
        beforeRename() {
          check(path);
        },
      });
      return path;
    },
  };
}
