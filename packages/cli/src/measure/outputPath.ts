import { assertLiteralMediaOutput } from "@hyperframes/parsers/literal-media-input";
import { assertSeparateOutput } from "./media.js";

// A staged encode can succeed even when the final rename would replace the input.
export function assertCopyOutput(input: string, out: string, flag: "--out" | "--normalize") {
  assertLiteralMediaOutput(out);
  assertSeparateOutput(out, [input], flag);
}
