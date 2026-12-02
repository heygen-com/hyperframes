import { finishStep } from "../../auto/look.js";
import { defineCommand } from "../../utils/defineCommand.js";
import type { Example } from "../_examples.js";
import { jsonArg, projectArg, runStep, workArg } from "./shared.js";

export const examples: Example[] = [
  ["Close the run and print its done event", "hyperframes auto finish --work .hyperframes/auto"],
];

export default defineCommand({
  meta: {
    name: "finish",
    description:
      "Take off what the last look (look.json; none is no result) found broken on sight, and print the run's done event: captions, effects on the timeline, effects left out. Offline",
  },
  args: { work: workArg, project: projectArg, json: jsonArg },
  async run({ args }) {
    await runStep(String(args.work), async (work) => finishStep(work!), args.project);
  },
});
