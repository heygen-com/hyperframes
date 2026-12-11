import { defineCommand } from "../../utils/defineCommand.js";
import type { Example } from "../_examples.js";
import { jsonArg, libraryArg, projectArg, runStep, workArg } from "./shared.js";

export const examples: Example[] = [
  [
    "Check the plan model's answer",
    "hyperframes auto parts --plan .hyperframes/auto/plan-answer.json --work .hyperframes/auto",
  ],
];

export default defineCommand({
  meta: {
    name: "parts",
    description:
      "Check the plan model's answer; ok writes fit-ask-<k>.json, one fit call's input per part, refused says why. Offline",
  },
  args: {
    plan: {
      type: "string",
      description: "The plan model's answer (its text or its JSON)",
      required: true,
    },
    work: workArg,
    project: projectArg,
    library: libraryArg,
    json: jsonArg,
  },
  async run({ args }) {
    await runStep("parts", args);
  },
});
