// `hyperframes auto`'s local steps on their own, for a sandbox that runs them as one bundled file without the
// whole CLI: `node auto-steps.mjs <step> [flags]`. Each prints the same JSON object as `hyperframes auto <step>`.
// Snapshots and transcripts (HeyGen's, signed in) come from a HyperFrames CLI: HF_AUTO_CLI, else `hyperframes` on
// PATH, so pin it beside the bundle. `read` downloads hand and pose tracking into the cache on first use.
import { parseArgs } from "node:util";
import { useCli } from "./auto/cutouts.js";
import {
  failureOf,
  type StepName,
  STEPS,
  StepUsageError,
  stepOutput,
} from "./auto/stepCommands.js";
import { type NextArgs, nextRound } from "./auto/next.js";
import { terminalText } from "./media-use/lib/terminal-text.mjs";

const OPTIONS = {
  work: { type: "string" },
  project: { type: "string" },
  library: { type: "string" },
  out: { type: "string" },
  style: { type: "string" },
  note: { type: "string" },
  "run-id": { type: "string" },
  plan: { type: "string" },
  fit: { type: "string" },
  part: { type: "string" },
  again: { type: "string" },
  last: { type: "boolean" },
  recheck: { type: "boolean" },
  id: { type: "string" },
  file: { type: "string" },
  json: { type: "boolean" },
  transcript: { type: "string" },
  brand: { type: "string" },
  "until-ms": { type: "string" },
  stay: { type: "boolean" },
} as const;

const isStep = (name: string | undefined): name is StepName => STEPS.some((step) => step === name);

function flagsOf(args: string[]) {
  try {
    return parseArgs({ args, options: OPTIONS, allowPositionals: true });
  } catch (err) {
    throw new StepUsageError(messageOf(err));
  }
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

function useNamedCli(named: string | undefined): void {
  if (named && /\.[cm]?js$/.test(named)) useCli(process.execPath, [named]);
  else useCli(named || "hyperframes");
}

async function main(argv: string[]): Promise<number> {
  const [name, ...rest] = argv;
  if (name === "next") return next(rest);
  try {
    if (!isStep(name)) throw new StepUsageError(`the step is one of ${STEPS.join(", ")}`);
    const { values, positionals } = flagsOf(rest);
    useNamedCli(process.env.HF_AUTO_CLI);
    const status = (message: string) => console.error(terminalText(message));
    const output = await stepOutput(name, { ...values, clip: positionals[0] }, status);
    console.log(JSON.stringify({ ok: true, ...output }));
    return 0;
  } catch (err) {
    console.log(JSON.stringify(failureOf(err, messageOf(err))));
    return 1;
  }
}

const roundOf = (args: string[]): NextArgs => {
  const { values, positionals } = flagsOf(args);
  if (!values.work) throw new StepUsageError("--work is needed");
  const until = Number(values["until-ms"]);
  return {
    work: values.work,
    project: values.project,
    clip: positionals[0],
    library: values.library,
    runId: values["run-id"],
    transcript: values.transcript,
    note: values.note,
    brand: values.brand,
    ...(until > 0 ? { untilMs: until } : {}),
    stay: values.stay === true,
  };
};

/** One round of a run whose model calls and cut-outs the server makes: events, then the line the server acts on. */
async function next(args: string[]): Promise<number> {
  try {
    const round = roundOf(args);
    useNamedCli(process.env.HF_AUTO_CLI);
    const line = await nextRound(round, (event) => console.log(JSON.stringify(event)));
    console.log(JSON.stringify(line));
    return line.type === "error" ? 1 : 0;
  } catch (err) {
    console.log(JSON.stringify({ type: "error", code: "usage", message: messageOf(err) }));
    return 1;
  }
}

const code = await main(process.argv.slice(2));
process.stdout.once("finish", () => process.exit(code)).end();
