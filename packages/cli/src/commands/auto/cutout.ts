import { defineCommand } from "../../utils/defineCommand.js";
import type { Example } from "../_examples.js";
import { jsonArg, libraryArg, projectArg, runStep, workArg } from "./shared.js";

export const examples: Example[] = [
  [
    "Put the cut-out of p42's seconds under it",
    "hyperframes auto cutout --id p42 --file cut-p42.webm --work .hyperframes/auto",
  ],
];

export default defineCommand({
  meta: {
    name: "cutout",
    description:
      "Put one effect's cut-out (a WebM with alpha of its seconds) under it and place the effect. Offline",
  },
  args: {
    id: { type: "string", description: "The effect's id, as place named it", required: true },
    file: { type: "string", description: "The cut-out of its seconds", required: true },
    work: workArg,
    project: projectArg,
    library: libraryArg,
    json: jsonArg,
  },
  async run({ args }) {
    await runStep("cutout", args);
  },
});
