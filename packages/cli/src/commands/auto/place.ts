import { defineCommand } from "../../utils/defineCommand.js";
import type { Example } from "../_examples.js";
import { jsonArg, libraryArg, projectArg, runStep, workArg } from "./shared.js";

export const examples: Example[] = [
  [
    "Check part 1's fit and put its effects on the timeline",
    "hyperframes auto place --fit .hyperframes/auto/fit-1.json --work .hyperframes/auto",
  ],
  [
    "Put right one effect the layout check found wrong (layout --no-look)",
    "hyperframes auto place --again p42 --fit .hyperframes/auto/layout-p42.json --work .hyperframes/auto",
  ],
  [
    "Take the last model's answer even with faults code cannot put right",
    "hyperframes auto place --fit .hyperframes/auto/fit-2.json --work .hyperframes/auto --last",
  ],
];

export default defineCommand({
  meta: {
    name: "place",
    description:
      "Check one fit answer and write its effects into index.html, live; says which effects wait for a cut-out. Offline",
  },
  args: {
    fit: {
      type: "string",
      description: "The fit model's answer for part k, named fit-<k>.json",
      required: true,
    },
    part: { type: "string", description: "The part's number (default: from the file name)" },
    again: {
      type: "string",
      description:
        "The answer puts right this one effect (from `layout --no-look`): edits its page as last edited",
    },
    last: {
      type: "boolean",
      description: "The answer came from the last model there is: keep what passes",
      default: false,
    },
    work: workArg,
    project: projectArg,
    library: libraryArg,
    json: jsonArg,
  },
  async run({ args }) {
    await runStep("place", args);
  },
});
