import { terminalLines, terminalText } from "@hyperframes/core";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { AskError, HttpAsker } from "../../auto/ask.js";
import { kitWork } from "../../auto/kitWork.js";
import { Refused } from "../../auto/refused.js";
import { type Event, run } from "../../auto/run.js";
import { Work } from "../../auto/work.js";
import { failCommand } from "../../utils/commandResult.js";
import { defineCommand } from "../../utils/defineCommand.js";
import { normalizeErrorMessage } from "../../utils/errorMessage.js";
import type { Example } from "../_examples.js";

export const examples: Example[] = [
  [
    "Effects and captions across the clip, every change told as a JSON line",
    "hyperframes auto run clip.mp4 --library .hyperframes/effects --json",
  ],
  [
    "With what the person asked for",
    'hyperframes auto run clip.mp4 --library .hyperframes/effects --note "keep it calm, no big zooms" --json',
  ],
];

interface Begin {
  dir: string;
  project: string;
  library: string;
  clip: string;
  style: string;
  channels: string;
  note: string;
}

const onStatus = (message: string) => console.error(terminalText(message));

const beginOf = (args: Record<string, unknown>, project: string, library: string): Begin => ({
  dir: resolve(String(args.out ?? join(project, ".hyperframes", "auto"))),
  project,
  library,
  clip: String(args.clip),
  style: args.style ? String(args.style) : "",
  channels: args.channels ? resolve(String(args.channels)) : "",
  note: String(args.note ?? ""),
});

async function begun(given: Begin, asker: HttpAsker, json: boolean): Promise<Work> {
  const { dir, project, library, clip, style, channels, note } = given;
  const say = (line: object) => json && console.log(JSON.stringify(line));
  if (!channels)
    return Work.create(
      dir,
      {
        project,
        library,
        clip,
        run_id: randomUUID(),
        ...(style ? { style } : {}),
      },
      onStatus,
    );
  say({
    type: "step",
    step: "kit",
    message: "Choosing a creator's look for your clip",
  });
  const { work, kit } = await kitWork({
    dir,
    project,
    base: library,
    channels,
    clip,
    runId: randomUUID(),
    asker,
    onStatus,
    note,
  });
  say({
    type: "kit",
    main: kit.main,
    aux: kit.aux,
    borrowed: kit.borrowed,
    why: kit.why,
  });
  return work;
}

export default defineCommand({
  meta: {
    name: "run",
    description:
      "Every step in one go: the model calls through the HeyGen Auto service and the cut-outs on your plan, effects written live into index.html (nothing is rendered). With --json, one event per line",
  },
  args: {
    clip: {
      type: "positional",
      description: "The clip, as the project's index.html plays it",
      required: true,
    },
    library: {
      type: "string",
      description: "The effects library folder",
      required: true,
    },
    style: {
      type: "string",
      description: "A style preset of the library (<library>/presets/<id>)",
    },
    channels: {
      type: "string",
      description:
        "A folder with channels.json: the effects come from one creator channel chosen for the clip, a second to fill in, and at most two components borrowed from the others; --library then gives only the caption templates",
    },
    note: {
      type: "string",
      description: "What the person asks for, in their own words",
    },
    out: {
      type: "string",
      description: "The run's work folder (default .hyperframes/auto)",
    },
    project: {
      type: "string",
      description: "The project folder (default: this folder)",
    },
    look: {
      type: "boolean",
      description:
        "Fit each effect in a short loop (up to four rounds or two minutes) that looks at the film and puts right what is wrong (--no-look to skip: the fit is asked again for what the layout check finds)",
      default: true,
    },
    "layout-check": {
      type: "boolean",
      description:
        "Check each effect's layout once placed and put right text out of the frame (--no-layout-check to skip)",
      default: true,
    },
    json: {
      type: "boolean",
      description: "One JSON event per line on stdout",
      default: false,
    },
  },
  async run({ args }) {
    const json = Boolean(args.json);
    const project = resolve(String(args.project ?? "."));
    const library = resolve(String(args.library));
    const tell = (event: Event | { type: "error"; code: string; message: string }) => {
      if (json) console.log(JSON.stringify(event));
      else if (event.type === "step") console.error(terminalText(event.message));
      else if (event.type === "done")
        console.log(
          terminalLines(
            [
              `Done: ${event.captions} captions and ${event.effects.length} effects are on the timeline.`,
              ...event.effects.map(
                (e) => `${e.start.toFixed(1)}-${e.end.toFixed(1)} s ${e.effect}`,
              ),
              ...event.left_out.map(
                (e) =>
                  `left out: ${e.start.toFixed(1)}-${e.end.toFixed(1)} s ${e.effect}: ${e.reason}`,
              ),
            ].join("\n"),
          ),
        );
      else if (event.type === "error") console.error(terminalText(event.message));
    };
    let work: Work | null = null;
    try {
      const asker = new HttpAsker();
      work = await begun(beginOf(args, project, library), asker, json);
      await run(work, asker, tell, {
        note: String(args.note ?? ""),
        look: args.look !== false,
        layoutCheck: args["layout-check"] !== false,
      });
    } catch (err) {
      tell({
        type: "error",
        code:
          err instanceof AskError ? err.code : err instanceof Refused ? "refused" : "runtime_error",
        message: normalizeErrorMessage(err),
      });
      failCommand(1, err);
    } finally {
      await work?.close();
    }
  },
});
