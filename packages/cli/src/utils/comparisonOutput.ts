import { compareFiles, unchangedFile } from "@hyperframes/core/file-id";
import { type BigIntStats, realpathSync, statSync } from "node:fs";
import { relative } from "node:path";
import { CliUsageError } from "./commandResult.js";
import { sameFile } from "./sameFile.js";

type OpenedInput = { path: string; stat?: BigIntStats };

/** Check before capture and again on each rename attempt, including inputs opened during staging. */
export function comparisonOutputCheck(outPath: string, inputs: readonly string[]) {
  const destination = () => statSync(outPath, { bigint: true, throwIfNoEntry: false });
  const before = destination();
  return (opened: readonly OpenedInput[] = []): undefined => {
    const current = destination();
    if ((before || current) && !unchangedFile(before, current))
      throw new CliUsageError(
        "The output changed during comparison. Choose a different --out file.",
      );
    const resolvedOutput = current ? realpathSync.native(outPath) : outPath;
    if (
      inputs.some((input) => sameFile(outPath, input, false)) ||
      opened.some(
        (file) =>
          compareFiles(current, file.stat) === "same" || relative(resolvedOutput, file.path) === "",
      )
    )
      throw new CliUsageError("Choose a different --out file to keep the comparison inputs.");
  };
}
