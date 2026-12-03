import { defineCommand } from "../../utils/defineCommand.js";
import type { Example } from "../_examples.js";
import { jsonArg, libraryArg, projectArg, runStep, workArg } from "./shared.js";

export const examples: Example[] = [
  [
    "Snapshot each placed effect for the look call",
    "hyperframes auto look --work .hyperframes/auto",
  ],
];

export default defineCommand({
  meta: {
    name: "look",
    description:
      "Snapshot each placed effect at three moments, check the face is not drawn over, and write look-ask.json: one look call's input per effect. Offline",
  },
  args: { work: workArg, project: projectArg, library: libraryArg, json: jsonArg },
  async run({ args }) {
    await runStep("look", args);
  },
});
