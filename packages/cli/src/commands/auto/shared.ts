// What every `hyperframes auto` step shares: one JSON object on stdout, ok or refused with the reason a model is told, and
// progress on stderr.
import { resolve } from "node:path";
import { terminalText } from "@hyperframes/core";
import { Refused } from "../../auto/refused.js";
import { Work } from "../../auto/work.js";
import { failCommand } from "../../utils/commandResult.js";
import { normalizeErrorMessage } from "../../utils/errorMessage.js";

export const workArg = {
  type: "string",
  description: "The run's work folder (written by `auto read`)",
  required: true,
} as const;

export const projectArg = {
  type: "string",
  description: "The project folder, where index.html is (default: the one `auto read` was given)",
} as const;

export const jsonArg = {
  type: "boolean",
  description: "Accepted for symmetry; output is always JSON",
  default: false,
} as const;

const status = (message: string) => console.error(terminalText(message));

/** Runs one step on a work folder; a refusal is an answer the model is asked again with. */
export async function runStep(
  dir: string | null,
  step: (work: Work | null) => Promise<object>,
  project?: unknown,
): Promise<void> {
  const at = typeof project === "string" && project ? resolve(project) : undefined;
  const work = dir ? await Work.open(dir, status, at).catch((err: unknown) => err) : null;
  try {
    if (work instanceof Error) throw work;
    console.log(JSON.stringify({ ok: true, ...(await step(work instanceof Work ? work : null)) }));
  } catch (err) {
    const message = normalizeErrorMessage(err);
    console.log(
      JSON.stringify(
        err instanceof Refused
          ? { ok: false, refused: message, error: { code: "refused", message } }
          : { ok: false, error: { code: "runtime_error", message } },
      ),
    );
    failCommand(1, err);
  } finally {
    if (work instanceof Work) await work.close();
  }
}

export { status };
