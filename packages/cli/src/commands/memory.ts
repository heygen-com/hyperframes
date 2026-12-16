import { terminalText } from "@hyperframes/core";
import { c } from "../ui/colors.js";
import { CliUsageError } from "../utils/commandResult.js";
import { defineCommand } from "../utils/defineCommand.js";
import { failCaught } from "../utils/jsonError.js";
import {
  addMemory,
  memoryPath,
  memoryTextProblem,
  readMemory,
  removeMemory,
  type MemoryItem,
} from "../utils/userMemory.js";
import type { Example } from "./_examples.js";

export const examples: Example[] = [
  ["List what agents should remember about you", "hyperframes memory"],
  [
    "Remember a preference on this machine",
    'hyperframes memory add "Never open Studio in my browser"',
  ],
  ["Forget item 2", "hyperframes memory remove 2"],
  ["Read the list as JSON", "hyperframes memory --json"],
];

const SUBCOMMANDS = ["list", "add", "remove"] as const;

function printList(items: MemoryItem[]): void {
  console.log();
  if (items.length === 0) {
    console.log(`  ${c.dim("Nothing remembered yet.")}`);
    console.log(`  ${c.dim("Add one:")} ${c.accent('hyperframes memory add "<preference>"')}`);
  } else {
    for (const item of items) {
      console.log(`  ${c.bold(String(item.id).padStart(3))}  ${terminalText(item.text)}`);
    }
  }
  console.log();
  console.log(`  ${c.dim("Stored in")} ${c.accent(terminalText(memoryPath()))}`);
  console.log();
}

function parseId(raw: string | undefined): number {
  const id = Number(raw);
  if (!raw || !Number.isInteger(id) || id < 1) {
    throw new CliUsageError(
      `remove needs an item number from \`hyperframes memory\`, got ${JSON.stringify(raw ?? "")}`,
    );
  }
  return id;
}

type Subcommand = (typeof SUBCOMMANDS)[number];
const isSubcommand = (word: string): word is Subcommand =>
  (SUBCOMMANDS as readonly string[]).includes(word);

function runList(json: boolean): void {
  const items = readMemory();
  if (json) console.log(JSON.stringify({ ok: true, path: memoryPath(), items }));
  else printList(items);
}

function runAdd(text: string, json: boolean): void {
  const problem = memoryTextProblem(text);
  if (problem) throw new CliUsageError(problem);
  const result = addMemory(text);
  if (json) {
    console.log(JSON.stringify({ ok: true, ...result }));
    return;
  }
  const verb = result.added ? "Remembered" : "Already remembered";
  console.log(
    `\n  ${c.success("\u2713")}  ${verb} as ${c.bold(String(result.item.id))}: ${terminalText(result.item.text)}\n`,
  );
}

function runRemove(raw: string, json: boolean): void {
  const id = parseId(raw);
  const removed = removeMemory(id);
  if (!removed) {
    throw new CliUsageError(`No item ${id}. Run \`hyperframes memory\` to see the numbers.`, {
      code: "memory_item_not_found",
    });
  }
  if (json) console.log(JSON.stringify({ ok: true, removed }));
  else console.log(`\n  ${c.success("\u2713")}  Forgot: ${terminalText(removed.text)}\n`);
}

const RUNS: Record<Subcommand, (value: string, json: boolean) => void> = {
  list: (_value, json) => runList(json),
  add: runAdd,
  remove: runRemove,
};

export default defineCommand({
  meta: {
    name: "memory",
    description: "Remember your preferences for agents across every project on this machine",
  },
  args: {
    subcommand: {
      type: "positional",
      description: "list (default), add <text>, or remove <id>",
      required: false,
    },
    value: {
      type: "positional",
      description: "The text to remember (add) or the item number (remove)",
      required: false,
    },
    json: { type: "boolean", description: "Output as JSON", default: false },
  },
  async run({ args }) {
    const json = Boolean(args.json);
    const subcommand = args.subcommand ?? "list";
    try {
      if (!isSubcommand(subcommand)) {
        throw new CliUsageError(
          `Unknown subcommand ${JSON.stringify(subcommand)}: use ${SUBCOMMANDS.join(", ")}`,
        );
      }
      RUNS[subcommand](typeof args.value === "string" ? args.value : "", json);
    } catch (error) {
      failCaught(error, json, (message) => `${c.error("\u2717")}  ${message}`);
    }
  },
});
