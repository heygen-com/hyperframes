import { defineCommand } from "../../utils/defineCommand.js";
import type { Example } from "../_examples.js";
import { jsonArg, libraryArg, projectArg, runStep, workArg } from "./shared.js";

export const examples: Example[] = [
  [
    "Make the look's answers and check those effects once more",
    "hyperframes auto faults --work .hyperframes/auto",
  ],
];

export default defineCommand({
  meta: {
    name: "faults",
    description:
      "Between look and finish: make the edits in look.json (an edit that does not apply leaves the page as it was), check the changed effects and what the layout check found once more, and take off what is still wrong, its seconds filled. `finish` does this when it was not run. Offline",
  },
  args: { work: workArg, project: projectArg, library: libraryArg, json: jsonArg },
  async run({ args }) {
    await runStep("faults", args);
  },
});
