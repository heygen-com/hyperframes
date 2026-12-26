import { defineCommand } from "../../utils/defineCommand.js";
import type { Example } from "../_examples.js";
import { jsonArg, runStep } from "./shared.js";

export const examples: Example[] = [
  [
    "Read the clip in this project for the plan call",
    "hyperframes auto read clip.mp4 --library .hyperframes/effects --out .hyperframes/auto",
  ],
];

export default defineCommand({
  meta: {
    name: "read",
    description:
      "Read the clip (words, stills, hands and head, shots) and write plan-ask.json: the plan call's input. The words come from a transcript beside the clip, else from HeyGen's speech model (the audio is sent to HeyGen and billed)",
  },
  args: {
    clip: {
      type: "positional",
      description: "The clip, as the project's index.html plays it",
      required: true,
    },
    library: { type: "string", description: "The effects library folder", required: true },
    out: { type: "string", description: "The run's work folder (default .hyperframes/auto)" },
    project: { type: "string", description: "The project folder (default: this folder)" },
    style: {
      type: "string",
      description: "A style preset of the library (<library>/presets/<id>)",
    },
    note: {
      type: "string",
      description: "What the person asks for, in their own words (goes into the plan call)",
    },
    "run-id": {
      type: "string",
      description: "The run's id, sent with every model call (default: a new one)",
    },
    json: jsonArg,
  },
  async run({ args }) {
    await runStep("read", args);
  },
});
