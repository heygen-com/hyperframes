import { nextRound } from "../../auto/next.js";
import { CliUsageError, failCommand } from "../../utils/commandResult.js";
import { defineCommand } from "../../utils/defineCommand.js";
import { normalizeErrorMessage } from "../../utils/errorMessage.js";
import type { Example } from "../_examples.js";
import { jsonArg, projectArg } from "./shared.js";

export const examples: Example[] = [
  [
    "The first round of a run whose model calls and cut-outs a server makes",
    "hyperframes auto next clip.mp4 --work=.hyperframes/auto --library=effects --run-id=7f3c --transcript=clip.transcript.json",
  ],
  ["Each round after it", "hyperframes auto next --work=.hyperframes/auto"],
];

export default defineCommand({
  meta: {
    name: "next",
    description:
      "One round of the whole run for a server with no network in its sandbox: the round goes as far as the answers in <work>/mailbox let it, writes what it waits on to <work>/mailbox/needs, and ends with one JSON line (waiting, continue, done or error). Offline",
  },
  args: {
    clip: {
      type: "positional",
      description: "The clip, as the project's index.html plays it (first round only)",
      required: false,
    },
    work: {
      type: "string",
      description: "The run's work folder, relative to the project",
      required: true,
    },
    project: projectArg,
    library: { type: "string", description: "The effects library folder (first round only)" },
    "run-id": {
      type: "string",
      description: "The run's id; a new one starts the work folder again (first round only)",
    },
    transcript: {
      type: "string",
      description:
        "The clip's words, relative to the project; none is a clip with no speech (first round only)",
    },
    note: {
      type: "string",
      description: "What the person asks for, in their own words (first round only)",
    },
    brand: { type: "string", description: "The project's brand kit folder (first round only)" },
    "until-ms": {
      type: "string",
      description: "End the round with `continue` after this many milliseconds",
    },
    json: jsonArg,
  },
  async run({ args }) {
    const until = Number(args["until-ms"]);
    if (args["until-ms"] !== undefined && !(until > 0))
      throw new CliUsageError("--until-ms is a number of milliseconds above 0");
    let line: Awaited<ReturnType<typeof nextRound>>;
    try {
      line = await nextRound(
        {
          work: String(args.work),
          project: args.project,
          clip: args.clip,
          library: args.library,
          runId: args["run-id"],
          transcript: args.transcript,
          note: args.note,
          brand: args.brand,
          ...(until > 0 ? { untilMs: until } : {}),
        },
        (event) => console.log(JSON.stringify(event)),
      );
    } catch (err) {
      line = { type: "error", code: "usage", message: normalizeErrorMessage(err) };
    }
    console.log(JSON.stringify(line));
    if (line.type === "error") failCommand(1, new Error(line.message));
  },
});
