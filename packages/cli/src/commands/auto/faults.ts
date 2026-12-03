import { defineCommand } from "../../utils/defineCommand.js";
import type { Example } from "../_examples.js";
import { jsonArg, libraryArg, projectArg, runStep, workArg } from "./shared.js";

export const examples: Example[] = [
  [
    "Ask the fit again for each effect the look found broken",
    "hyperframes auto faults --work .hyperframes/auto",
  ],
];

export default defineCommand({
  meta: {
    name: "faults",
    description:
      "Optional, between look and finish: for each effect look.json or the face check found broken, write again-ask-<id>.json (the fit asked again). Place the answer with `place --again <id>`, then look again. Offline",
  },
  args: { work: workArg, project: projectArg, library: libraryArg, json: jsonArg },
  async run({ args }) {
    await runStep("faults", args);
  },
});
