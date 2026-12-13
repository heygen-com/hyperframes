// `hyperframes auto`'s local steps on their own, for a sandbox that runs them as one bundled file without the
// whole CLI: `node auto-steps.mjs <step> [flags]`. Each prints the same JSON object as `hyperframes auto <step>`.
// Snapshots and transcripts (HeyGen's, signed in) come from a HyperFrames CLI by absolute path: HF_AUTO_CLI, else
// `hyperframes` from a trusted PATH folder, so pin it beside the bundle. `read` fetches hand and pose tracking once.
import "./utils/windowsExeSearch.js";
import { childCli } from "./auto/childCli.js";
import { useCli } from "./auto/cutouts.js";
import {
  failureOf,
  type StepName,
  STEPS,
  StepUsageError,
  stepOutput,
} from "./auto/stepCommands.js";
import { nextRound } from "./auto/next.js";
import { flagsOf, roundOf } from "./auto/stepFlags.js";
import { terminalText } from "./media-use/lib/terminal-text.mjs";

const isStep = (name: string | undefined): name is StepName => STEPS.some((step) => step === name);

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

const useFoundCli = () =>
  useCli((projectFolders) => childCli(process.env.HF_AUTO_CLI, projectFolders));

async function main(argv: string[]): Promise<number> {
  const [name, ...rest] = argv;
  if (name === "next") return next(rest);
  try {
    if (!isStep(name)) throw new StepUsageError(`the step is one of ${STEPS.join(", ")}`);
    const { values, positionals } = flagsOf(rest);
    useFoundCli();
    const status = (message: string) => console.error(terminalText(message));
    const output = await stepOutput(name, { ...values, clip: positionals[0] }, status);
    console.log(JSON.stringify({ ok: true, ...output }));
    return 0;
  } catch (err) {
    console.log(JSON.stringify(failureOf(err, messageOf(err))));
    return 1;
  }
}

/** One round of a run whose model calls and cut-outs the server makes: events, then the line the server acts on. */
async function next(args: string[]): Promise<number> {
  try {
    const round = roundOf(args);
    useFoundCli();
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
