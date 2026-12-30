import { workOutlivesClosedStderr } from "../utils/stepLines.js";
import { terminalLines } from "@hyperframes/core/terminal-text";
import * as clack from "@clack/prompts";
import type {
  ConfirmOptions,
  PasswordOptions,
  SelectOptions,
  SpinnerOptions,
  SpinnerResult,
  TextOptions,
} from "@clack/prompts";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import { isUnattended } from "../utils/attendedTerminal.js";
import { CliUsageError } from "../utils/commandResult.js";

// The only module that imports @clack/prompts (a lint rule enforces it), so no command can
// prompt, or draw a spinner, where nobody is there to see it.

export { cancel, intro, isCancel, log, note, outro } from "@clack/prompts";

/** A command that would ask for confirmation, run where nobody can answer. */
export function confirmationRequired(command: string, hint: string): never {
  throw new CliUsageError(
    `${command} asks for confirmation, and this run cannot answer a prompt.`,
    { hint, code: "confirmation_required" },
  );
}

function assertCanPrompt(): void {
  if (!isUnattended()) return;
  throw new CliUsageError("This command asks a question, and this run cannot answer a prompt.", {
    hint: "Pass the answer as a flag; the command's --help lists them.",
    code: "prompt_unavailable",
  });
}

export function confirm(opts: ConfirmOptions): Promise<boolean | symbol> {
  assertCanPrompt();
  return clack.confirm(opts);
}

export function select<Value>(opts: SelectOptions<Value>): Promise<Value | symbol> {
  assertCanPrompt();
  return clack.select(opts);
}

export function text(opts: TextOptions): Promise<string | symbol> {
  assertCanPrompt();
  return clack.text(opts);
}

export function password(opts: PasswordOptions): Promise<string | symbol> {
  assertCanPrompt();
  return clack.password(opts);
}

type TypedAnswer = "yes" | "no" | "none" | "interrupted";

const TYPED_ANSWERS = new Map<string, TypedAnswer>([
  ["y", "yes"],
  ["yes", "yes"],
  ["n", "no"],
  ["no", "no"],
]);

const DROP_EARLIER_INPUT_MS = 100;

/** Drops what was typed before the question, an unfinished line too. The end of input or Ctrl-C settles it here. */
function dropEarlierInput(): Promise<TypedAnswer | undefined> {
  const { stdin } = process;
  return new Promise((resolve) => {
    let settled: TypedAnswer | undefined;
    const onData = (typed: Buffer) => {
      if (typed.includes("\u0003")) settled = "interrupted";
    };
    const onEnd = () => {
      settled ??= "none";
    };
    const finish = () => {
      stdin.off("data", onData).off("end", onEnd).pause();
      stdin.setRawMode(false);
      resolve(settled);
    };
    stdin.setRawMode(true);
    stdin.on("data", onData).on("end", onEnd);
    // When other work holds the timer up, the immediate still lets waiting input be read first.
    setTimeout(() => setImmediate(finish), DROP_EARLIER_INPUT_MS);
  });
}

/** One line typed after the question. Any other text, end of input and `waitMs` without a line are "none". */
export async function askTypedYesOrNo(question: string, waitMs: number): Promise<TypedAnswer> {
  const settled = await dropEarlierInput();
  if (settled) return settled;
  return new Promise((resolve) => {
    const terminal = createInterface({ input: process.stdin, output: process.stderr });
    let answer: TypedAnswer = "none";
    let lineEnded = false;
    const timer = setTimeout(() => terminal.close(), waitMs);
    terminal.on("SIGINT", () => {
      answer = "interrupted";
      terminal.close();
    });
    terminal.on("close", () => {
      clearTimeout(timer);
      if (!lineEnded) process.stderr.write("\n");
      resolve(answer);
    });
    terminal.question(question, (line) => {
      lineEnded = true;
      answer = TYPED_ANSWERS.get(line.trim().toLowerCase()) ?? "none";
      terminal.close();
    });
  });
}

const PROGRESS_LINE_EVERY_MS = 30_000;

export function lineSpinner(): SpinnerResult {
  workOutlivesClosedStderr();
  let saidAt = -Infinity;
  let ended = false;
  const say = (message?: string) => {
    if (!message) return;
    saidAt = Date.now();
    process.stderr.write(`${terminalLines(stripVTControlCharacters(message))}\n`);
  };
  const end = (message?: string) => {
    ended = true;
    say(message);
  };
  return {
    start: (message) => {
      ended = false;
      say(message);
    },
    message: (message) => {
      if (!ended && Date.now() - saidAt >= PROGRESS_LINE_EVERY_MS) say(message);
    },
    stop: end,
    cancel: end,
    error: end,
    clear: () => {},
    isCancelled: false,
  };
}

/** Unattended, the start, the outcome and at most one step in 30 s are each a plain line on stderr. */
export function spinner(opts?: SpinnerOptions): SpinnerResult {
  return isUnattended() ? lineSpinner() : clack.spinner(opts);
}
