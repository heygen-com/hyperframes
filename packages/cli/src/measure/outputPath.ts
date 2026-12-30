import { assertLiteralMediaOutput } from "@hyperframes/parsers/literal-media-input";
import { sameFile } from "../utils/sameFile.js";
import { Fix } from "./media.js";

// A staged encode can succeed even when the final rename would replace the input.
export function assertCopyOutput(input: string, out: string, flag: "--out" | "--normalize") {
  assertLiteralMediaOutput(out);
  if (sameFile(out, input, false))
    throw new Fix(
      `${flag} and the input refer to the same file`,
      `choose a different file for ${flag}`,
    );
}
