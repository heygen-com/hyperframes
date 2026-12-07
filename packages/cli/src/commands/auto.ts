import { defineCommand } from "../utils/defineCommand.js";
import type { Example } from "./_examples.js";

export const examples: Example[] = [
  [
    "Read a project's clip for the plan call (sends the audio to HeyGen to transcribe when no transcript is beside it)",
    "hyperframes auto read clip.mp4 --library .hyperframes/effects --out .hyperframes/auto",
  ],
  [
    "Check the plan model's answer and write the fit calls' inputs",
    "hyperframes auto parts --plan .hyperframes/auto/plan-answer.json --work .hyperframes/auto",
  ],
  [
    "Check one fit answer and put its effects on the timeline",
    "hyperframes auto place --fit .hyperframes/auto/fit-1.json --work .hyperframes/auto",
  ],
];

const subCommands = {
  read: () => import("./auto/read.js").then((m) => m.default),
  parts: () => import("./auto/parts.js").then((m) => m.default),
  place: () => import("./auto/place.js").then((m) => m.default),
  cutout: () => import("./auto/cutout.js").then((m) => m.default),
  layout: () => import("./auto/layout.js").then((m) => m.default),
  look: () => import("./auto/look.js").then((m) => m.default),
  faults: () => import("./auto/faults.js").then((m) => m.default),
  finish: () => import("./auto/finish.js").then((m) => m.default),
  kit: () => import("./auto/kit.js").then((m) => m.default),
  run: () => import("./auto/run.js").then((m) => m.default),
  next: () => import("./auto/next.js").then((m) => m.default),
};

export default defineCommand({
  meta: {
    name: "auto",
    description:
      "Effects and captions across a talking-head clip, chosen for it: local steps around the plan, fit and look model calls; the clip is transcribed on HeyGen",
  },
  subCommands,
});
