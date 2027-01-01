import { defineCommand } from "../../utils/defineCommand.js";
import type { Example } from "../_examples.js";
import { jsonArg, libraryArg, projectArg, runStep, workArg } from "./shared.js";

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
      "Between cutout and look: check each placed effect's layout in one headless page. Captions under an effect's text are taken off its seconds, what hides its text is hidden, and text out of place is moved or made smaller. What code cannot put right waits for `look`. With --no-look, an effect still out of the frame, out of its box or over the face gets layout-ask-<id>.json instead (the fit asked again; place the answer with `place --again <id>`), then `--recheck` takes off what is still wrong",
  },
  args: {
    work: workArg,
    project: projectArg,
    library: libraryArg,
    recheck: {
      type: "boolean",
      description:
        "With --no-look: check again what the first pass asked the fit about; take off what is still wrong",
      default: false,
    },
    look: {
      type: "boolean",
      description:
        "Leave what code cannot put right to the look round (--no-look: ask the fit again instead)",
      default: true,
    },
    json: jsonArg,
  },
  async run({ args }) {
    await runStep("layout", args);
  },
});
