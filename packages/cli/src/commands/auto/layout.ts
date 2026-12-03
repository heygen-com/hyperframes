import { defineCommand } from "../../utils/defineCommand.js";
import type { Example } from "../_examples.js";
import { jsonArg, projectArg, runStep, workArg } from "./shared.js";

export const examples: Example[] = [
  ["Check each placed effect's layout", "hyperframes auto layout --work .hyperframes/auto"],
  [
    "After the fit was asked again, check those effects again",
    "hyperframes auto layout --work .hyperframes/auto --recheck",
  ],
];

export default defineCommand({
  meta: {
    name: "layout",
    description:
      "Between cutout and look: check each placed effect's layout in one headless page. Captions under an effect's text are taken off its seconds and what hides its text is hidden; an effect out of the frame, out of its box or over the face gets layout-ask-<id>.json (the fit asked again; place the answer with `place --again <id>`). Then `--recheck`: text still out of place is made smaller, then the effect is taken off",
  },
  args: {
    work: workArg,
    project: projectArg,
    recheck: {
      type: "boolean",
      description:
        "Check again what the first pass asked the fit about; make its text smaller, else take it off",
      default: false,
    },
    json: jsonArg,
  },
  async run({ args }) {
    await runStep("layout", args);
  },
});
