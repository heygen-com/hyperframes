import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { terminalText } from "@hyperframes/core";
import { AskError, HttpAsker } from "../../auto/ask.js";
import { kitWork } from "../../auto/kitWork.js";
import { Refused } from "../../auto/refused.js";
import { failCommand } from "../../utils/commandResult.js";
import { defineCommand } from "../../utils/defineCommand.js";
import { normalizeErrorMessage } from "../../utils/errorMessage.js";
import type { Example } from "../_examples.js";

export const examples: Example[] = [
  [
    "Choose the clip's two creator channels and lay out their effects as the run's library",
    "hyperframes auto kit clip.mp4 --library .hyperframes/effects --channels ~/channels --json",
  ],
];

const codeOf = (err: unknown): string =>
  err instanceof AskError ? err.code : err instanceof Refused ? "refused" : "runtime_error";

export default defineCommand({
  meta: {
    name: "kit",
    description:
      "Choose the creator channels a clip's effects come from (one main, one to fill in, at most two components borrowed from the others) and lay them out as a library for the other steps: pass the `library` it prints as --library. Two model calls through the HeyGen Auto service; places nothing",
  },
  args: {
    clip: {
      type: "positional",
      description: "The clip, as the project's index.html plays it",
      required: true,
    },
    library: {
      type: "string",
      description: "The base effects library: the kit keeps its caption templates",
      required: true,
    },
    channels: { type: "string", description: "The folder with channels.json", required: true },
    out: { type: "string", description: "The run's work folder (default .hyperframes/auto)" },
    project: { type: "string", description: "The project folder (default: this folder)" },
    "run-id": {
      type: "string",
      description: "The run's id, sent with every model call (default: a new one)",
    },
    json: { type: "boolean", description: "One JSON object on stdout", default: false },
  },
  async run({ args }) {
    const project = resolve(String(args.project ?? "."));
    const say = (line: object, plain: string) =>
      console.log(args.json ? JSON.stringify(line) : terminalText(plain));
    try {
      const { work, kit } = await kitWork({
        dir: resolve(String(args.out ?? join(project, ".hyperframes", "auto"))),
        project,
        base: resolve(String(args.library)),
        channels: resolve(String(args.channels)),
        clip: String(args.clip),
        runId: String(args["run-id"] ?? randomUUID()),
        asker: new HttpAsker(),
        onStatus: (message) => console.error(terminalText(message)),
      });
      await work.close();
      say(
        {
          ok: true,
          run_id: work.state.run_id,
          work: work.dir,
          library: work.state.library,
          main: kit.main,
          aux: kit.aux,
          borrowed: kit.borrowed,
          why: kit.why,
          effects: Object.keys(kit.of).length,
        },
        `Main: ${kit.main.name}. Second: ${kit.aux.name}. Borrowed: ${kit.borrowed.map((one) => one.id).join(", ") || "none"}. ${kit.why}`,
      );
    } catch (err) {
      const message = normalizeErrorMessage(err);
      say({ ok: false, error: { code: codeOf(err), message } }, message);
      failCommand(1, err);
    }
  },
});
