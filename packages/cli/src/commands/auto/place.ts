import { basename, resolve } from "node:path";
import { placeStep } from "../../auto/steps.js";
import { CliUsageError } from "../../utils/commandResult.js";
import { defineCommand } from "../../utils/defineCommand.js";
import type { Example } from "../_examples.js";
import { jsonArg, projectArg, runStep, workArg } from "./shared.js";

export const examples: Example[] = [
  [
    "Check part 1's fit and put its effects on the timeline",
    "hyperframes auto place --fit .hyperframes/auto/fit-1.json --work .hyperframes/auto",
  ],
  [
    "Put right one effect the look found broken",
    "hyperframes auto place --again p42 --fit .hyperframes/auto/again-p42.json --work .hyperframes/auto",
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
      description: "The answer puts right this one effect (from `faults`): merged into its values",
    },
    last: {
      type: "boolean",
      description: "The answer came from the last model there is: keep what passes",
      default: false,
    },
    work: workArg,
    project: projectArg,
    json: jsonArg,
  },
  async run({ args }) {
    const named = args.part ?? /fit-(\d+)/.exec(basename(String(args.fit)))?.[1];
    const k = named === undefined ? null : Number(named);
    if (k === null ? !args.again : !Number.isInteger(k) || k < 1)
      throw new CliUsageError(
        "--part is the part's number, or --fit is named fit-<k>.json, or --again names the effect",
      );
    await runStep(
      String(args.work),
      async (work) => {
        const done = await placeStep(
          work!,
          resolve(String(args.fit)),
          k,
          Boolean(args.last),
          args.again ? String(args.again) : null,
        );
        return {
          placed: done.placed.map(({ p, notes }) => ({
            id: p.id,
            effect: p.effect.id,
            start: p.start,
            end: p.end,
            notes,
          })),
          cutouts: done.cutouts,
          dropped: done.dropped,
          layers: done.layers,
        };
      },
      args.project,
    );
  },
});
