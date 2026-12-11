import { defineCommand } from "../../utils/defineCommand.js";
import type { Example } from "../_examples.js";
import { jsonArg, libraryArg, projectArg, runStep, workArg } from "./shared.js";

export const examples: Example[] = [
  [
    "Frames of each fitted effect for its look call",
    "hyperframes auto look --work .hyperframes/auto",
  ],
];

export default defineCommand({
  meta: {
    name: "look",
    description:
      'Frames of each fitted effect as the film shows it, captions over it, at up to three moments its words are on screen, and look-ask.json: one look call per effect (also look-ask-<id>.json), with the effect\'s page and what the layout check still finds. Answers go into look.json as {"<id>": answer}: OK, or edits to the page. Offline',
  },
  args: { work: workArg, project: projectArg, library: libraryArg, json: jsonArg },
  async run({ args }) {
    await runStep("look", args);
  },
});
