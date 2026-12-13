import { nextRound } from "../../auto/next.js";
import { requestCliExit } from "../../utils/commandResult.js";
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
  [
    "A round that goes on as the server answers, until the run is done",
    "hyperframes auto next --work=.hyperframes/auto --stay",
  ],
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
      description: "The run's work folder, relative to the project (required)",
    },
    project: projectArg,
    library: {
      type: "string",
      description:
        "The effects library folder (first round; again on each later round when it is outside the project)",
    },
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
    stay: {
      type: "boolean",
      description:
        "Stay in the round while the run waits: each need's answer is read from mailbox/answers/<id>.json once the server writes it, and the round ends on done, an error or --until-ms",
      default: false,
    },
    "until-ms": {
      type: "string",
      description: "End the round with `continue` after this many milliseconds",
    },
    json: jsonArg,
  },
  async run({ args }) {
    // As the steps bundle does: every outcome is one last line, and the process ends with it, since a round that stops
    // on `continue` leaves its own work running and the next round must not start beside it.
    const until = Number(args["until-ms"]);
    let line: Awaited<ReturnType<typeof nextRound>>;
    try {
      if (!args.work) throw new Error("--work is needed");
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
          stay: args.stay === true,
        },
        (event) => console.log(JSON.stringify(event)),
      );
    } catch (err) {
      line = { type: "error", code: "usage", message: normalizeErrorMessage(err) };
    }
    console.log(JSON.stringify(line));
    requestCliExit(line.type === "error" ? 1 : 0);
  },
});
