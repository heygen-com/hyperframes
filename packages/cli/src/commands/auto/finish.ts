import { defineCommand } from "../../utils/defineCommand.js";
import type { Example } from "../_examples.js";
import { jsonArg, libraryArg, projectArg, runStep, workArg } from "./shared.js";

export const examples: Example[] = [
  ["Close the run and print its done event", "hyperframes auto finish --work .hyperframes/auto"],
];

export default defineCommand({
  meta: {
    name: "finish",
    description:
      "Make the look's answers when `faults` did not, and print the run's done event: captions, effects on the timeline, effects left out. Offline",
  },
  args: { work: workArg, project: projectArg, library: libraryArg, json: jsonArg },
  async run({ args }) {
    await runStep("finish", args);
  },
});
