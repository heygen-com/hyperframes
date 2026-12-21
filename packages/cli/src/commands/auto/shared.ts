// What every `hyperframes auto` step shares: one JSON object on stdout, ok or refused with the reason a model is told, and
// progress on stderr.
import { terminalText } from "@hyperframes/core";
import {
  failureOf,
  type StepArgs,
  type StepName,
  StepUsageError,
  stepOutput,
} from "../../auto/stepCommands.js";
import { CliUsageError, failCommand } from "../../utils/commandResult.js";
import { normalizeErrorMessage } from "../../utils/errorMessage.js";

export const workArg = {
  type: "string",
  description: "The run's work folder (written by `auto read`)",
  required: true,
} as const;

export const projectArg = {
  type: "string",
  description:
    "The project folder, where index.html is (default: the one `auto read` was given). Required when the current folder does not hold the work folder",
} as const;

export const libraryArg = {
  type: "string",
  description:
    "The effects library folder (default: the one `auto read` was given, when it is inside the project)",
} as const;

export const jsonArg = {
  type: "boolean",
  description: "Accepted for symmetry; output is always JSON",
  default: false,
} as const;

const status = (message: string) => console.error(terminalText(message));

/** Runs one step and prints its one JSON object; a refusal is an answer the model is asked again with. */
export async function runStep(name: StepName, args: StepArgs): Promise<void> {
  try {
    console.log(JSON.stringify({ ok: true, ...(await stepOutput(name, args, status)) }));
  } catch (err) {
    if (err instanceof StepUsageError) throw new CliUsageError(err.message);
    console.log(JSON.stringify(failureOf(err, normalizeErrorMessage(err))));
    failCommand(1, err);
  }
}
